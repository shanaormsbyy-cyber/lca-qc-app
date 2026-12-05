const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { setCheckStaff } = require('../lib/checkStaff');
const { getLoc, and, checkInLoc } = require('../lib/location');

// Turn the GROUP_CONCAT of team members into an array: staff_ids = everyone the check counts for.
function withStaffIds(check) {
  check.staff_ids = check.staff_ids_csv ? String(check.staff_ids_csv).split(',').map(Number) : (check.staff_id ? [check.staff_id] : []);
  delete check.staff_ids_csv;
  return check;
}
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { notifyCheckComplete, notifyBelowThreshold } = require('../services/slack');

const UPLOADS_DIR = process.env.NODE_ENV === 'production'
  ? '/app/data/uploads'
  : path.join(__dirname, '..', 'uploads');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `qc_${req.params.id}_${Date.now()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

const router = express.Router();
router.use(requireAuth);

// ─── Checklists ───────────────────────────────────────────────────────────────

const parseRS = cl => {
  try { cl.repeatable_sections = JSON.parse(cl.repeatable_sections || '[]'); } catch { cl.repeatable_sections = []; }
  return cl;
};

router.get('/checklists', (req, res) => {
  const { includeArchived } = req.query;
  const checklists = db.prepare(
    includeArchived ? 'SELECT * FROM qc_checklists ORDER BY name'
                    : 'SELECT * FROM qc_checklists WHERE archived=0 OR archived IS NULL ORDER BY name'
  ).all();
  checklists.forEach(cl => {
    parseRS(cl);
    cl.items = db.prepare('SELECT * FROM qc_checklist_items WHERE checklist_id=? ORDER BY order_idx').all(cl.id);
  });
  res.json(checklists);
});

router.get('/checklists/:id', (req, res) => {
  const cl = db.prepare('SELECT * FROM qc_checklists WHERE id=?').get(req.params.id);
  if (!cl) return res.status(404).json({ error: 'Not found' });
  parseRS(cl);
  cl.items = db.prepare('SELECT * FROM qc_checklist_items WHERE checklist_id=? ORDER BY order_idx').all(cl.id);
  res.json(cl);
});

router.post('/checklists', requireAdmin, (req, res) => {
  const { name, description, items, repeatable_sections } = req.body;
  let clId;
  db.exec('BEGIN');
  try {
    const result = db.prepare('INSERT INTO qc_checklists (name, description, repeatable_sections) VALUES (?, ?, ?)').run(name, description || '', JSON.stringify(repeatable_sections || []));
    clId = result.lastInsertRowid;
    (items || []).forEach((item, i) => {
      db.prepare('INSERT INTO qc_checklist_items (checklist_id, text, category, score_type, weight, order_idx) VALUES (?, ?, ?, ?, ?, ?)')
        .run(clId, item.text, item.category || '', item.score_type || 'pass_fail', item.weight || 1, i);
    });
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: e.message });
  }
  res.json({ id: clId });
});

router.put('/checklists/:id', requireAdmin, (req, res) => {
  const { name, description, items, repeatable_sections } = req.body;
  const clId = req.params.id;
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE qc_checklists SET name=?, description=?, repeatable_sections=? WHERE id=?').run(name, description || '', JSON.stringify(repeatable_sections || []), clId);

    // Get existing item ids for this checklist
    const existing = db.prepare('SELECT id FROM qc_checklist_items WHERE checklist_id=? ORDER BY order_idx').all(clId);

    // Update existing rows in-place where possible; insert extras; delete removed
    (items || []).forEach((item, i) => {
      if (existing[i]) {
        db.prepare('UPDATE qc_checklist_items SET text=?, category=?, score_type=?, weight=?, order_idx=? WHERE id=?')
          .run(item.text, item.category || '', item.score_type || 'pass_fail', item.weight || 1, i, existing[i].id);
      } else {
        db.prepare('INSERT INTO qc_checklist_items (checklist_id, text, category, score_type, weight, order_idx) VALUES (?, ?, ?, ?, ?, ?)')
          .run(clId, item.text, item.category || '', item.score_type || 'pass_fail', item.weight || 1, i);
      }
    });
    // Remove any extra old rows (items were deleted by user) — only safe if not referenced
    for (let i = (items || []).length; i < existing.length; i++) {
      const used = db.prepare('SELECT COUNT(*) as cnt FROM qc_check_items WHERE item_id=?').get(existing[i].id);
      if (used.cnt === 0) {
        db.prepare('DELETE FROM qc_checklist_items WHERE id=?').run(existing[i].id);
      }
      // If in use, leave the row — it won't appear in future checks but historical data stays intact
    }

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: e.message });
  }
  res.json({ ok: true });
});

router.put('/checklists/:id/archive', requireAdmin, (req, res) => {
  const { archived } = req.body;
  db.prepare('UPDATE qc_checklists SET archived=? WHERE id=?').run(archived ? 1 : 0, req.params.id);
  res.json({ ok: true });
});

router.delete('/checklists/:id', requireAdmin, (req, res) => {
  const inUse = db.prepare('SELECT COUNT(*) as cnt FROM qc_checks WHERE checklist_id=?').get(req.params.id);
  if (inUse.cnt > 0) {
    return res.status(409).json({ error: `This checklist is used by ${inUse.cnt} QC check(s) and cannot be deleted. Remove those checks first, or archive this checklist instead.` });
  }
  db.prepare('DELETE FROM qc_checklists WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

router.put('/checklists/:id/set-default', requireAdmin, (req, res) => {
  const { default_for } = req.body; // 'staff', 'property', or null to clear
  if (default_for && !['staff', 'property'].includes(default_for)) {
    return res.status(400).json({ error: 'default_for must be staff, property, or null' });
  }
  // Clear any existing default for this type
  if (default_for) {
    db.prepare("UPDATE qc_checklists SET default_for=NULL WHERE default_for=?").run(default_for);
  }
  db.prepare("UPDATE qc_checklists SET default_for=? WHERE id=?").run(default_for || null, req.params.id);
  res.json({ ok: true });
});

// ─── Checks ───────────────────────────────────────────────────────────────────

router.get('/checks', (req, res) => {
  const checks = db.prepare(`
    SELECT qc.*,
      p.name as property_name,
      s.name as staff_name,
      (SELECT GROUP_CONCAT(cs.staff_id) FROM qc_check_staff cs WHERE cs.check_id = qc.id) as staff_ids_csv,
      cl.name as checklist_name,
      m1.name as scheduled_by_name,
      m2.name as assigned_to_name
    FROM qc_checks qc
    JOIN properties p ON p.id = qc.property_id
    LEFT JOIN staff s ON s.id = qc.staff_id
    JOIN qc_checklists cl ON cl.id = qc.checklist_id
    JOIN managers m1 ON m1.id = qc.scheduled_by_id
    JOIN managers m2 ON m2.id = qc.assigned_to_id
    WHERE 1=1${(loc => and(loc, checkInLoc('qc', loc)))(getLoc(req))}
    ORDER BY qc.date DESC
  `).all();
  res.json(checks.map(withStaffIds));
});

router.get('/checks/:id', (req, res) => {
  const check = db.prepare(`
    SELECT qc.*,
      p.name as property_name,
      s.name as staff_name,
      (SELECT GROUP_CONCAT(cs.staff_id) FROM qc_check_staff cs WHERE cs.check_id = qc.id) as staff_ids_csv,
      cl.name as checklist_name,
      m1.name as scheduled_by_name,
      m2.name as assigned_to_name
    FROM qc_checks qc
    JOIN properties p ON p.id = qc.property_id
    LEFT JOIN staff s ON s.id = qc.staff_id
    JOIN qc_checklists cl ON cl.id = qc.checklist_id
    JOIN managers m1 ON m1.id = qc.scheduled_by_id
    JOIN managers m2 ON m2.id = qc.assigned_to_id
    WHERE qc.id = ?
  `).get(req.params.id);
  if (!check) return res.status(404).json({ error: 'Not found' });
  withStaffIds(check);

  const items = db.prepare(`
    SELECT qci.id, qci.check_id, qci.item_id, qci.score, qci.notes, qci.na,
           qi.text, qi.score_type, qi.weight, qi.order_idx,
           COALESCE(qci.room_label, qi.category) as category
    FROM qc_check_items qci
    JOIN qc_checklist_items qi ON qi.id = qci.item_id
    WHERE qci.check_id = ?
    ORDER BY qci.id
  `).all(req.params.id);
  check.items = items;
  res.json(check);
});

router.post('/checks', (req, res) => {
  const { property_id, staff_id, staff_ids, checklist_id, assigned_to_id, date, notes, check_type, room_counts } = req.body;
  // Everyone who cleaned the property: staff_ids (several) or staff_id (one). The check counts for all of them.
  const teamIds = [...new Set([staff_id, ...(Array.isArray(staff_ids) ? staff_ids : [])].map(Number).filter(Boolean))];
  let checkId;
  db.exec('BEGIN');
  try {
    const result = db.prepare(`
      INSERT INTO qc_checks (property_id, staff_id, checklist_id, scheduled_by_id, assigned_to_id, date, notes, check_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(property_id, teamIds[0] || null, checklist_id, req.manager.id, assigned_to_id, date, notes || '', check_type || 'staff');
    checkId = result.lastInsertRowid;
    setCheckStaff(db, checkId, teamIds);

    const checklist = db.prepare('SELECT * FROM qc_checklists WHERE id=?').get(checklist_id);
    let repeatableSections = [];
    try { repeatableSections = JSON.parse(checklist.repeatable_sections || '[]'); } catch { repeatableSections = []; }

    const templateItems = db.prepare('SELECT * FROM qc_checklist_items WHERE checklist_id=? ORDER BY order_idx').all(checklist_id);

    // Group template items by category, preserving first-appearance order
    const categoryOrder = [];
    const itemsByCategory = {};
    templateItems.forEach(item => {
      const cat = item.category || '';
      if (!itemsByCategory[cat]) { categoryOrder.push(cat); itemsByCategory[cat] = []; }
      itemsByCategory[cat].push(item);
    });

    // Insert items, expanding repeatable sections by room_counts
    categoryOrder.forEach(cat => {
      const catItems = itemsByCategory[cat];
      if (repeatableSections.includes(cat)) {
        const count = Math.min(Math.max(parseInt(room_counts?.[cat]) || 1, 1), 20);
        for (let n = 1; n <= count; n++) {
          const label = count > 1 ? `${cat} ${n}` : null;
          catItems.forEach(item => {
            db.prepare('INSERT INTO qc_check_items (check_id, item_id, room_label) VALUES (?, ?, ?)').run(checkId, item.id, label);
          });
        }
      } else {
        catItems.forEach(item => {
          db.prepare('INSERT INTO qc_check_items (check_id, item_id, room_label) VALUES (?, ?, ?)').run(checkId, item.id, null);
        });
      }
    });

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: e.message });
  }
  res.json({ id: checkId });
});

router.put('/checks/:id', (req, res) => {
  const { assigned_to_id, date, notes, status, signed_off_by, items, reclean_required, reclean_minutes } = req.body;
  db.exec('BEGIN');
  try {
    if (items) {
      items.forEach(item => {
        // Preserve null scores as null — null means unscored, not fail
        const score = (item.score === null || item.score === undefined) ? null : item.score;
        db.prepare('UPDATE qc_check_items SET score=?, notes=?, na=? WHERE id=?')
          .run(score, item.notes || '', item.na ? 1 : 0, item.id);
      });

      // Recalculate score — N/A items and unscored (null) items excluded from both total and max
      const checkItems = db.prepare(`
        SELECT qci.score, qci.na, qi.score_type, qi.weight
        FROM qc_check_items qci
        JOIN qc_checklist_items qi ON qi.id = qci.item_id
        WHERE qci.check_id = ?
      `).all(req.params.id);

      let total = 0, max = 0;
      checkItems.forEach(ci => {
        if (ci.na) return;
        if (ci.score === null || ci.score === undefined) return; // unscored — exclude
        const w = ci.weight || 1;
        if (ci.score_type === 'pass_fail') {
          total += ci.score * w;
          max += w;
        } else {
          total += ci.score * w;
          max += 5 * w;
        }
      });
      const pct = max ? (total / max) * 100 : 0;
      db.prepare('UPDATE qc_checks SET total_score=?, max_score=?, score_pct=? WHERE id=?')
        .run(total, max, pct, req.params.id);
    }

    const updates = [];
    const params = [];
    if (assigned_to_id !== undefined) { updates.push('assigned_to_id=?'); params.push(assigned_to_id); }
    if (date !== undefined) { updates.push('date=?'); params.push(date); }
    if (notes !== undefined) { updates.push('notes=?'); params.push(notes); }
    if (status !== undefined) { updates.push('status=?'); params.push(status); }
    if (signed_off_by !== undefined) {
      updates.push('signed_off_by=?', 'signed_off_at=?');
      params.push(signed_off_by, new Date().toISOString());
    }
    if (reclean_required !== undefined) { updates.push('reclean_required=?'); params.push(reclean_required !== null ? (reclean_required ? 1 : 0) : null); }
    if (reclean_minutes !== undefined) { updates.push('reclean_minutes=?'); params.push(reclean_minutes !== null ? parseInt(reclean_minutes) : null); }
    if (updates.length) {
      params.push(req.params.id);
      db.prepare(`UPDATE qc_checks SET ${updates.join(',')} WHERE id=?`).run(...params);
    }

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return res.status(500).json({ error: e.message });
  }

  // Fire Slack notifications after successful commit
  if (req.body.status === 'complete') {
    notifyCheckComplete(req.params.id).catch(() => {});
    notifyBelowThreshold(req.params.id).catch(() => {});
  }

  res.json({ ok: true });
});

router.delete('/checks/:id', (req, res) => {
  db.prepare('DELETE FROM qc_check_staff WHERE check_id=?').run(req.params.id);
  db.prepare('DELETE FROM qc_checks WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// AI summary for corrective actions
router.post('/checks/:id/ai-summary', async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'AI not configured — set ANTHROPIC_API_KEY' });

  const check = db.prepare(`
    SELECT qc.*, p.name as property_name, s.name as staff_name
    FROM qc_checks qc
    JOIN properties p ON p.id = qc.property_id
    LEFT JOIN staff s ON s.id = qc.staff_id
    WHERE qc.id = ?
  `).get(req.params.id);
  if (!check) return res.status(404).json({ error: 'Not found' });

  const items = db.prepare(`
    SELECT qci.score, qci.notes, qci.na, qi.text, qi.category, qi.score_type, qi.weight,
      COALESCE(qci.room_label, qi.category) as room_label
    FROM qc_check_items qci
    JOIN qc_checklist_items qi ON qi.id = qci.item_id
    WHERE qci.check_id = ?
    ORDER BY qci.id
  `).all(req.params.id);

  const passed = [];
  const failed = [];
  items.forEach(item => {
    if (item.na) return;
    const fail = item.score_type === 'pass_fail' ? item.score === 0 : item.score <= 2;
    const label = item.room_label || item.category || 'General';
    if (fail) failed.push(`- ${label}: ${item.text}${item.notes ? ` (note: ${item.notes})` : ''}`);
    else passed.push(`- ${label}: ${item.text}`);
  });

  const checkTypeLabel = check.check_type === 'property' ? 'property health check' : 'cleaner performance check';
  const subjectLabel = check.check_type === 'property'
    ? `the property "${check.property_name}"`
    : `${check.staff_name || 'the cleaner'} at "${check.property_name}"`;

  const prompt = `You are a professional cleaning quality control manager. Write a concise corrective actions paragraph (3-5 sentences) for ${subjectLabel} following a ${checkTypeLabel}.

Score: ${check.score_pct != null ? Math.round(check.score_pct) + '%' : 'not yet scored'}

Passed items:
${passed.slice(0, 20).join('\n') || 'None recorded'}

Failed/low-scoring items:
${failed.slice(0, 20).join('\n') || 'None — all items passed'}

Write ONE paragraph that:
1. Acknowledges what was done well (reference specific passed areas)
2. Clearly states what needs improvement (reference the specific failed items)
3. Gives practical, actionable steps to address those issues

Be constructive, professional, and direct. Do not use bullet points — write in flowing prose.`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 400,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await response.json();
    if (!response.ok) return res.status(500).json({ error: data.error?.message || 'AI request failed' });
    const text = data.content?.[0]?.text || '';
    res.json({ summary: text.trim() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /qc/checks/:id/voice-analyse — AI maps voice transcript to checklist items
router.post('/checks/:id/voice-analyse', async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY
    || db.prepare("SELECT value FROM settings WHERE key='anthropic_api_key'").get()?.value;
  if (!apiKey) return res.status(503).json({ error: 'AI not configured — add your Anthropic API key in Settings' });

  const { transcript } = req.body;
  if (!transcript || transcript.trim().length < 10) {
    return res.status(400).json({ error: 'Transcript is too short' });
  }

  const check = db.prepare('SELECT * FROM qc_checks WHERE id = ?').get(req.params.id);
  if (!check) return res.status(404).json({ error: 'Check not found' });

  const items = db.prepare(`
    SELECT qci.id, qci.item_id, qi.text, qi.score_type, qi.weight,
      COALESCE(qci.room_label, qi.category) as room_label,
      qi.category
    FROM qc_check_items qci
    JOIN qc_checklist_items qi ON qi.id = qci.item_id
    WHERE qci.check_id = ?
    ORDER BY qci.id
  `).all(req.params.id);

  db.prepare('UPDATE qc_checks SET voice_transcript = ? WHERE id = ?').run(transcript.trim(), req.params.id);

  const itemList = items.map(i => ({
    id: i.id,
    text: i.text,
    room_label: i.room_label || i.category || 'General',
  }));

  const prompt = `You are a QC inspection assistant for a professional cleaning company. A manager recorded a voice note describing specific issues found during an inspection.

Your job: match every problem the manager mentioned to the checklist item that covers that THING (the fixture, appliance, surface or area), even if the item's wording describes a different task for it.

RULES — read carefully:
1. Match on the thing, not the exact task. If the manager describes any problem with something an item covers, fail that item. E.g. item "Dishwasher emptied" + manager says "dishwasher not wiped" → fail the dishwasher item. Item "Toilet clean inside and outside" + "toilet seat loose" → fail the toilet item.
2. Only fail items about the thing that was mentioned. "The toilet was dirty" fails the toilet item only — NOT the shower, sink or other bathroom items unless those were mentioned too. Never fail an item just because it is in the same room.
3. A broad item covers its examples: "Appliances clean (oven, microwave, kettle)" covers a dirty kettle; "All surfaces dust-free" covers dusty skirting boards or sills.
4. If the manager says something positive or neutral about an area, do not fail anything in it.
5. Use "ambiguous" ONLY when the same issue could apply to multiple distinct rooms (e.g. "the bed wasn't made" when there are separate Bedroom 1 and Bedroom 2 items).
6. If a problem was mentioned but NO item covers that thing, put it in "unmatched" — never drop it silently.
7. Everything not mentioned as a problem is PASSED — do not include it anywhere.
8. Return ONLY valid JSON. No markdown, no explanation, nothing else.

Checklist items (use the "id" field in your response):
${JSON.stringify(itemList, null, 2)}

Voice note transcript:
"${transcript.trim()}"

Return this exact JSON format:
{
  "summary": "2-3 sentence plain English summary of exactly what the manager flagged",
  "fails": [
    { "item_id": 123, "reason": "direct quote or close paraphrase of what the manager said" }
  ],
  "ambiguous": [
    { "item_id": 456, "reason": "what was mentioned", "note": "why the specific room is unclear" }
  ],
  "unmatched": [
    { "issue": "close paraphrase of a problem the manager mentioned that no checklist item covers" }
  ]
}`;

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    const data = await response.json();
    if (!response.ok) return res.status(500).json({ error: data.error?.message || 'AI request failed' });

    const text = data.content?.[0]?.text || '';
    let parsed;
    try {
      const clean = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
      parsed = JSON.parse(clean);
    } catch {
      console.error('voice-analyse AI raw response:', text);
      return res.status(500).json({ error: 'AI returned malformed response — please try again.' });
    }

    res.json({
      summary: parsed.summary || '',
      fails: parsed.fails || [],
      ambiguous: parsed.ambiguous || [],
      unmatched: (parsed.unmatched || []).filter(u => u && u.issue).map(u => ({ issue: String(u.issue) })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Photos ───────────────────────────────────────────────────────────────────

router.get('/checks/:id/photos', (req, res) => {
  const photos = db.prepare('SELECT * FROM qc_check_photos WHERE check_id=? ORDER BY uploaded_at').all(req.params.id);
  res.json(photos);
});

router.post('/checks/:id/photos', upload.single('photo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const { category, item_id } = req.body;
  const result = db.prepare('INSERT INTO qc_check_photos (check_id, category, item_id, filename, original_name) VALUES (?, ?, ?, ?, ?)')
    .run(req.params.id, category || '', item_id ? parseInt(item_id) : null, req.file.filename, req.file.originalname);
  res.json({ id: result.lastInsertRowid, filename: req.file.filename });
});

router.delete('/photos/:photoId', (req, res) => {
  const photo = db.prepare('SELECT * FROM qc_check_photos WHERE id=?').get(req.params.photoId);
  if (!photo) return res.status(404).json({ error: 'Not found' });
  const filepath = path.join(UPLOADS_DIR, photo.filename);
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
  db.prepare('DELETE FROM qc_check_photos WHERE id=?').run(req.params.photoId);
  res.json({ ok: true });
});

module.exports = router;
