const express = require('express');
const { emit } = require('../emitter');
const { today } = require('../lib/dates');
const { LEVELS, competencyStatus, ensureCompetency, planStepTitle } = require('../lib/competency');
const { scopeIds, inScope } = require('../lib/scope');
const { makeUpload, handleUpload, cleanupFiles, uploadedFiles } = require('../middleware/upload');

// Assessments are recorded by level only; progress (used for sorting suggestions) follows the level.
const LEVEL_PROGRESS = { introduced: 33, practicing: 66, competent: 100 };

const LIST_SQL = `
  SELECT c.*, s.name AS staff_name, k.name AS skill_name, k.icon AS skill_icon, k.sort_order AS skill_sort,
         k.room_id, r.name AS room_name, r.sort_order AS room_sort,
         (SELECT MAX(a.date) FROM assessments a WHERE a.competency_id = c.id) AS last_assessed,
         EXISTS (SELECT 1 FROM plan_modules pm JOIN plans p ON p.id = pm.plan_id
                 WHERE p.staff_id = c.staff_id AND p.is_template = 0 AND p.status IN ('draft', 'active')
                   AND pm.skill_id = c.skill_id AND pm.title NOT LIKE 'Foundations — %') AS in_plan
  FROM competencies c
  JOIN staff s ON s.id = c.staff_id
  JOIN skills k ON k.id = c.skill_id
  LEFT JOIN competency_rooms r ON r.id = k.room_id
  WHERE s.archived = 0`;

// Rooms first (in their order; skills with no room last), then skills in their order.
const ROOM_ORDER = 'CASE WHEN r.id IS NULL THEN 1 ELSE 0 END, r.sort_order, k.sort_order';

// Add a competency's skill to the trainee's open training plan as one step ("Room — Skill").
// Returns { plan_id, added } — added = 0 when it was already in the plan.
function addCompetencyToPlan(db, c, managerId) {
  const { ensurePlanFor } = require('./foundations');
  const planId = ensurePlanFor(db, c.staff_id, managerId);
  const wanted = [{ title: planStepTitle(db, c.skill_id), notes: null }];
  const exists = db.prepare('SELECT 1 FROM plan_modules WHERE plan_id = ? AND title = ?');
  const fresh = wanted.filter(m => !exists.get(planId, m.title));
  if (fresh.length) {
    db.tx(() => {
      let order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM plan_modules WHERE plan_id = ?').get(planId).m;
      const ins = db.prepare('INSERT INTO plan_modules (plan_id, title, notes, skill_id, sort_order) VALUES (?, ?, ?, ?, ?)');
      for (const m of fresh) ins.run(planId, m.title, m.notes || null, c.skill_id, ++order);
    });
  }
  return { plan_id: planId, added: fresh.length };
}

function withStatus(rows, t) {
  return rows.map(r => ({ ...r, status: competencyStatus(r, t) }));
}

function photosFor(db, ownerType, ownerId) {
  return db.prepare('SELECT id, file_path, original_name, mime FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY id')
    .all(ownerType, ownerId)
    .map(p => ({ id: p.id, url: `/uploads/${p.file_path}`, original_name: p.original_name, mime: p.mime }));
}

function saveAttachments(db, ownerType, ownerId, files) {
  const ins = db.prepare('INSERT INTO attachments (owner_type, owner_id, file_path, original_name, mime, size) VALUES (?, ?, ?, ?, ?, ?)');
  for (const f of files) ins.run(ownerType, ownerId, f.filename, f.originalname, f.mimetype, f.size);
}

module.exports = (db, { uploadsDir }) => {
  const router = express.Router();
  const upload = makeUpload(uploadsDir);

  router.get('/', (req, res) => {
    const params = [];
    let sql = LIST_SQL;
    if (req.query.staff_id) { sql += ' AND c.staff_id = ?'; params.push(Number(req.query.staff_id)); }
    if (req.query.skill_id) { sql += ' AND c.skill_id = ?'; params.push(Number(req.query.skill_id)); }
    sql += ` ORDER BY ${ROOM_ORDER}, s.name`;
    const ids = scopeIds(db, req);
    res.json(withStatus(db.prepare(sql).all(...params).filter(c => inScope(ids, c.staff_id)), today()));
  });

  // "Assign Assessment": create (or update) the trainee×skill record.
  router.post('/', (req, res) => {
    const { staff_id, skill_id, due_date, required } = req.body || {};
    if (!staff_id || !skill_id) return res.status(400).json({ error: 'Trainee and skill are required' });
    const existing = db.prepare('SELECT * FROM competencies WHERE staff_id = ? AND skill_id = ?').get(staff_id, skill_id);
    const id = ensureCompetency(db, staff_id, skill_id, { required, due_date });
    // Un-requiring needs a reason (PUT /:id); assigning again can only add the requirement.
    const keepRequired = existing && existing.required ? 1 : (required ? 1 : 0);
    db.prepare('UPDATE competencies SET due_date = ?, required = ? WHERE id = ?').run(due_date || null, keepRequired, id);
    emit();
    res.json({ id });
  });

  router.post('/new-skill', (req, res) => {
    const { staff_id, name, category, required = true, due_date } = req.body || {};
    if (!staff_id || !name || !String(name).trim()) return res.status(400).json({ error: 'Trainee and skill name are required' });
    const id = db.tx(() => {
      const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM skills').get().m;
      const skillId = db.prepare('INSERT INTO skills (name, icon, category, required, sort_order) VALUES (?, ?, ?, 0, ?)')
        .run(String(name).trim(), 'badge-check', category || null, max + 1).lastInsertRowid;
      return ensureCompetency(db, staff_id, Number(skillId), { required, due_date });
    });
    emit();
    res.json({ id });
  });

  // Full breakdown of one trainee × skill: status, criteria, how it's taught, assessment history.
  router.get('/:id', (req, res) => {
    const c = db.prepare(LIST_SQL.replace('WHERE s.archived = 0', 'WHERE c.id = ?')).get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    const parse = (s) => { try { return JSON.parse(s || '[]'); } catch (_) { return []; } };
    const assessments = db.prepare(`SELECT a.*, m.name AS manager_name FROM assessments a
      LEFT JOIN managers m ON m.id = a.manager_id WHERE a.competency_id = ? ORDER BY a.date DESC, a.id DESC`).all(c.id)
      .map(a => ({ ...a, criteria: parse(a.criteria_json), photos: photosFor(db, 'assessment', a.id) }));
    const ob = db.prepare("SELECT id FROM onboardings WHERE staff_id = ? ORDER BY id DESC LIMIT 1").get(c.staff_id);
    res.json({
      ...c,
      status: competencyStatus(c, today()),
      criteria: db.prepare('SELECT id, text FROM skill_criteria WHERE skill_id = ? ORDER BY sort_order, id').all(c.skill_id),
      default_modules: db.prepare('SELECT id, title, notes FROM skill_default_modules WHERE skill_id = ? ORDER BY sort_order, id').all(c.skill_id),
      // Foundations prompts from the room with the same name as this skill (if there is one).
      foundation_prompts: db.prepare(`SELECT p.id, p.text, p.details FROM foundation_room_prompts p
        JOIN foundation_rooms r ON r.id = p.room_id
        WHERE LOWER(TRIM(r.name)) = (SELECT LOWER(TRIM(name)) FROM skills WHERE id = ?)
        ORDER BY p.sort_order, p.id`).all(c.skill_id),
      assessments,
      onboarding_id: ob ? ob.id : null,
    });
  });

  router.put('/:id', (req, res) => {
    const c = db.prepare('SELECT * FROM competencies WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    const b = req.body || {};
    const required = b.required !== undefined ? (b.required ? 1 : 0) : c.required;
    let reason = c.unrequired_reason;
    if (c.required && !required) {
      if (!b.unrequired_reason || !String(b.unrequired_reason).trim()) {
        return res.status(400).json({ error: 'A reason is required to remove a required skill' });
      }
      reason = String(b.unrequired_reason).trim();
    }
    if (required) reason = null;
    db.prepare('UPDATE competencies SET due_date = ?, required = ?, unrequired_reason = ? WHERE id = ?')
      .run(b.due_date !== undefined ? b.due_date : c.due_date, required, reason, c.id);
    emit();
    res.json({ ok: true });
  });

  // Add this skill's default modules (or one generic module) to the trainee's open training plan.
  router.post('/:id/add-to-plan', (req, res) => {
    const c = db.prepare('SELECT * FROM competencies WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    const out = addCompetencyToPlan(db, c, req.manager.id);
    if (!out.added) return res.status(409).json({ error: 'Already in their training plan' });
    emit();
    res.json({ ok: true, ...out });
  });

  // Add specific assessment criteria the trainee missed to their training plan, one step each
  // ("Skill — criterion"), so the plan focuses on just those points. body: { criteria: [text] }
  // Criteria of this skill that are steps in one of the trainee's open plans, and whether each step is done.
  router.get('/:id/criteria-in-plan', (req, res) => {
    const c = db.prepare('SELECT c.*, k.name AS skill_name FROM competencies c JOIN skills k ON k.id = c.skill_id WHERE c.id = ?').get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    const prefix = `${c.skill_name} — `;
    const rows = db.prepare(`SELECT m.title, m.completed FROM plan_modules m JOIN plans p ON p.id = m.plan_id
      WHERE p.staff_id = ? AND p.is_template = 0 AND p.status IN ('draft', 'active') AND m.skill_id = ?`).all(c.staff_id, c.skill_id);
    res.json(rows.filter(r => r.title.startsWith(prefix)).map(r => ({ text: r.title.slice(prefix.length), completed: !!r.completed })));
  });

  router.post('/:id/add-criteria-to-plan', (req, res) => {
    const c = db.prepare('SELECT c.*, k.name AS skill_name FROM competencies c JOIN skills k ON k.id = c.skill_id WHERE c.id = ?').get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    const criteria = [...new Set(((req.body && req.body.criteria) || []).map(t => String(t || '').trim()).filter(Boolean))];
    if (!criteria.length) return res.status(400).json({ error: 'Choose at least one criterion' });
    const { ensurePlanFor } = require('./foundations');
    const planId = ensurePlanFor(db, c.staff_id, req.manager.id);
    if (!planId) return res.status(404).json({ error: 'Trainee not found' });
    const exists = db.prepare('SELECT 1 FROM plan_modules WHERE plan_id = ? AND title = ?');
    let added = 0;
    db.tx(() => {
      let order = db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM plan_modules WHERE plan_id = ?').get(planId).m;
      const ins = db.prepare('INSERT INTO plan_modules (plan_id, title, notes, skill_id, sort_order) VALUES (?, ?, ?, ?, ?)');
      for (const text of criteria) {
        const title = `${c.skill_name} — ${text}`;
        if (exists.get(planId, title)) continue;
        ins.run(planId, title, null, c.skill_id, ++order);
        added++;
      }
    });
    emit();
    res.json({ ok: true, plan_id: planId, added });
  });

  // Assess a whole room for one trainee: a level for each skill in the room; skills not yet
  // competent can be added to their training plan in the same step.
  // body: { staff_id, room_id, date?, notes?, results: [{ skill_id, level, add_to_plan }] }
  router.post('/assess-room', (req, res) => {
    const b = req.body || {};
    const staffId = Number(b.staff_id);
    const roomId = Number(b.room_id);
    if (!db.prepare('SELECT id FROM staff WHERE id = ?').get(staffId)) return res.status(404).json({ error: 'Trainee not found' });
    if (!db.prepare('SELECT id FROM competency_rooms WHERE id = ?').get(roomId)) return res.status(404).json({ error: 'Room not found' });
    const results = Array.isArray(b.results) ? b.results : [];
    const inRoom = db.prepare('SELECT * FROM skills WHERE id = ? AND room_id = ?');
    for (const r of results) {
      if (!inRoom.get(Number(r.skill_id), roomId)) return res.status(400).json({ error: 'A skill is not in this room' });
      if (r.level && !['introduced', 'practicing', 'competent'].includes(r.level)) return res.status(400).json({ error: 'Level must be introduced, practicing or competent' });
    }
    const date = b.date || today();
    let assessed = 0;
    let planId = null;
    let addedToPlan = 0;
    db.tx(() => {
      for (const r of results) {
        if (!r.level) continue; // skipped skill
        const skill = inRoom.get(Number(r.skill_id), roomId);
        const cid = ensureCompetency(db, staffId, skill.id, { required: skill.required });
        db.prepare(`INSERT INTO assessments (competency_id, manager_id, date, level, notes) VALUES (?, ?, ?, ?, ?)`)
          .run(cid, req.manager.id, date, r.level, b.notes || null);
        db.prepare('UPDATE competencies SET level = ?, progress = ?, reassess_flag = 0, reassess_reason = NULL WHERE id = ?')
          .run(r.level, LEVEL_PROGRESS[r.level], cid);
        assessed++;
        if (r.add_to_plan && r.level !== 'competent') {
          const out = addCompetencyToPlan(db, { id: cid, staff_id: staffId, skill_id: skill.id }, req.manager.id);
          planId = out.plan_id;
          addedToPlan += out.added ? 1 : 0;
        }
      }
    });
    emit();
    res.json({ ok: true, assessed, added_to_plan: addedToPlan, plan_id: planId });
  });

  router.post('/:id/reassess', (req, res) => {
    const c = db.prepare('SELECT * FROM competencies WHERE id = ?').get(Number(req.params.id));
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (c.level !== 'competent') return res.status(400).json({ error: 'Only a competent skill can be flagged for reassessment' });
    const { reason, due_date } = req.body || {};
    db.prepare('UPDATE competencies SET reassess_flag = 1, reassess_reason = ?, due_date = ? WHERE id = ?')
      .run(reason || null, due_date || c.due_date, c.id);
    emit();
    res.json({ ok: true });
  });

  router.post('/:id/assessments', handleUpload(upload.array('photos', 10)), (req, res) => {
    const files = uploadedFiles(req);
    const c = db.prepare('SELECT * FROM competencies WHERE id = ?').get(Number(req.params.id));
    const fail = (status, error) => { cleanupFiles(req); res.status(status).json({ error }); };
    if (!c) return fail(404, 'Not found');
    const b = req.body || {};
    const score = b.score === undefined || b.score === '' ? null : Number(b.score);
    if (score !== null && (!Number.isFinite(score) || score < 0 || score > 100)) return fail(400, 'Score must be 0–100');
    if (!LEVELS.includes(b.level) || b.level === 'not_started') return fail(400, 'Level must be introduced, practicing or competent');
    const date = b.date || today();
    let id;
    try { id = db.tx(() => {
      const aid = Number(db.prepare(`INSERT INTO assessments (competency_id, manager_id, date, score, level, notes, criteria_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(c.id, req.manager.id, date, score, b.level, b.notes || null, b.criteria_json || null).lastInsertRowid);
      saveAttachments(db, 'assessment', aid, files);
      db.prepare('UPDATE competencies SET level = ?, progress = ?, reassess_flag = 0, reassess_reason = NULL WHERE id = ?')
        .run(b.level, score === null ? LEVEL_PROGRESS[b.level] : score, c.id);
      return aid;
    }); } catch (e) { cleanupFiles(req); throw e; }
    emit();
    res.json({ id });
  });

  router.get('/:id/assessments', (req, res) => {
    const rows = db.prepare(`SELECT a.*, m.name AS manager_name FROM assessments a
      LEFT JOIN managers m ON m.id = a.manager_id WHERE a.competency_id = ? ORDER BY a.date DESC, a.id DESC`).all(Number(req.params.id));
    res.json(rows.map(a => ({ ...a, photos: photosFor(db, 'assessment', a.id) })));
  });

  // Remove one assessment (e.g. a duplicate). The skill's level falls back to the latest remaining assessment.
  router.delete('/:id/assessments/:aid', (req, res) => {
    const cid = Number(req.params.id);
    const a = db.prepare('SELECT * FROM assessments WHERE id = ? AND competency_id = ?').get(Number(req.params.aid), cid);
    if (!a) return res.status(404).json({ error: 'Assessment not found' });
    db.tx(() => {
      db.prepare("DELETE FROM attachments WHERE owner_type = 'assessment' AND owner_id = ?").run(a.id);
      db.prepare('DELETE FROM assessments WHERE id = ?').run(a.id);
      const last = db.prepare('SELECT level, score FROM assessments WHERE competency_id = ? ORDER BY date DESC, id DESC LIMIT 1').get(cid);
      if (last) db.prepare('UPDATE competencies SET level = ?, progress = ? WHERE id = ?')
        .run(last.level, last.score == null ? LEVEL_PROGRESS[last.level] : last.score, cid);
      else db.prepare("UPDATE competencies SET level = 'not_started', progress = 0 WHERE id = ?").run(cid);
    });
    emit();
    res.json({ ok: true });
  });

  router.delete('/:id', (req, res) => {
    db.prepare('DELETE FROM competencies WHERE id = ?').run(Number(req.params.id));
    emit();
    res.json({ ok: true });
  });

  return router;
};

module.exports.photosFor = photosFor;
module.exports.saveAttachments = saveAttachments;
