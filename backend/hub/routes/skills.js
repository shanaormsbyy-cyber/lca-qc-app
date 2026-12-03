const express = require('express');
const { emit } = require('../emitter');

function loadSkills(db, includeArchived) {
  const skills = db.prepare(`SELECT k.*, r.name AS room_name FROM skills k LEFT JOIN competency_rooms r ON r.id = k.room_id
    ${includeArchived ? '' : 'WHERE k.archived = 0'} ORDER BY k.sort_order, k.id`).all();
  const crit = db.prepare('SELECT id, text FROM skill_criteria WHERE skill_id = ? ORDER BY sort_order, id');
  const mods = db.prepare('SELECT id, title, notes FROM skill_default_modules WHERE skill_id = ? ORDER BY sort_order, id');
  return skills.map(s => ({ ...s, criteria: crit.all(s.id), default_modules: mods.all(s.id) }));
}

module.exports = (db) => {
  const router = express.Router();

  router.get('/', (req, res) => res.json(loadSkills(db, req.query.include_archived === '1')));

  // ── Rooms (groups of skills) ──
  router.get('/rooms', (req, res) => {
    const all = req.query.include_archived === '1';
    res.json(db.prepare(`SELECT * FROM competency_rooms ${all ? '' : 'WHERE archived = 0'} ORDER BY sort_order, id`).all());
  });

  router.post('/rooms', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Room name is required' });
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM competency_rooms').get().m;
    const id = Number(db.prepare('INSERT INTO competency_rooms (name, sort_order) VALUES (?, ?)').run(name, max + 1).lastInsertRowid);
    emit();
    res.json({ id });
  });

  router.put('/rooms/order', (req, res) => {
    const ids = (req.body && req.body.ids) || [];
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be a list' });
    db.tx(() => { const up = db.prepare('UPDATE competency_rooms SET sort_order = ? WHERE id = ?'); ids.forEach((id, i) => up.run(i, Number(id))); });
    emit();
    res.json({ ok: true });
  });

  router.put('/rooms/:id', (req, res) => {
    const id = Number(req.params.id);
    const room = db.prepare('SELECT * FROM competency_rooms WHERE id = ?').get(id);
    if (!room) return res.status(404).json({ error: 'Room not found' });
    const b = req.body || {};
    if (b.name !== undefined && !String(b.name).trim()) return res.status(400).json({ error: 'Room name is required' });
    db.prepare('UPDATE competency_rooms SET name = ?, archived = ? WHERE id = ?').run(
      b.name !== undefined ? String(b.name).trim() : room.name,
      b.archived !== undefined ? (b.archived ? 1 : 0) : room.archived, id);
    emit();
    res.json({ ok: true });
  });

  // Deleting a room keeps its skills (they move to "Other").
  router.delete('/rooms/:id', (req, res) => {
    const id = Number(req.params.id);
    db.tx(() => {
      db.prepare('UPDATE skills SET room_id = NULL WHERE room_id = ?').run(id);
      db.prepare('DELETE FROM competency_rooms WHERE id = ?').run(id);
    });
    emit();
    res.json({ ok: true });
  });

  router.post('/', (req, res) => {
    const { name, icon, category, required, room_id } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
    const max = db.prepare('SELECT COALESCE(MAX(sort_order), -1) m FROM skills').get().m;
    const id = db.prepare('INSERT INTO skills (name, icon, category, required, sort_order, room_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(String(name).trim(), icon || 'badge-check', category || null, required ? 1 : 0, max + 1, room_id ? Number(room_id) : null).lastInsertRowid;
    emit();
    res.json({ id: Number(id) });
  });

  router.put('/order', (req, res) => {
    const ids = (req.body && req.body.ids) || [];
    db.tx(() => {
      const upd = db.prepare('UPDATE skills SET sort_order = ? WHERE id = ?');
      ids.forEach((id, i) => upd.run(i, id));
    });
    emit();
    res.json({ ok: true });
  });

  router.put('/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
    if (!existing) return res.status(404).json({ error: 'Skill not found' });
    const b = req.body || {};
    if (b.name !== undefined && !String(b.name).trim()) return res.status(400).json({ error: 'Name is required' });
    db.tx(() => {
      db.prepare('UPDATE skills SET name=?, icon=?, category=?, required=?, archived=?, room_id=? WHERE id=?').run(
        b.name !== undefined ? String(b.name).trim() : existing.name,
        b.icon !== undefined ? b.icon : existing.icon,
        b.category !== undefined ? b.category : existing.category,
        b.required !== undefined ? (b.required ? 1 : 0) : existing.required,
        b.archived !== undefined ? (b.archived ? 1 : 0) : existing.archived,
        b.room_id !== undefined ? (b.room_id ? Number(b.room_id) : null) : existing.room_id,
        id,
      );
      if (Array.isArray(b.criteria)) {
        db.prepare('DELETE FROM skill_criteria WHERE skill_id = ?').run(id);
        const ins = db.prepare('INSERT INTO skill_criteria (skill_id, text, sort_order) VALUES (?, ?, ?)');
        b.criteria.filter(t => t && String(t).trim()).forEach((t, i) => ins.run(id, String(t).trim(), i));
      }
      if (Array.isArray(b.default_modules)) {
        db.prepare('DELETE FROM skill_default_modules WHERE skill_id = ?').run(id);
        const ins = db.prepare('INSERT INTO skill_default_modules (skill_id, title, notes, sort_order) VALUES (?, ?, ?, ?)');
        b.default_modules.filter(m => m && m.title && String(m.title).trim())
          .forEach((m, i) => ins.run(id, String(m.title).trim(), m.notes || null, i));
      }
    });
    emit();
    res.json({ ok: true });
  });

  router.delete('/:id', (req, res) => {
    const id = Number(req.params.id);
    const used = db.prepare('SELECT COUNT(*) n FROM competencies WHERE skill_id = ?').get(id).n
      + db.prepare('SELECT COUNT(*) n FROM plan_modules WHERE skill_id = ?').get(id).n;
    if (used > 0) return res.status(409).json({ error: 'Skill is in use — archive it instead' });
    db.prepare('DELETE FROM skills WHERE id = ?').run(id);
    emit();
    res.json({ ok: true });
  });

  return router;
};
