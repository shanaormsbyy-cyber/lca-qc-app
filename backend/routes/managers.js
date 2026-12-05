const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth);

router.get('/', (req, res) => {
  res.json(db.prepare("SELECT id, username, name, COALESCE(role, 'admin') AS role FROM managers ORDER BY name").all());
});

const ROLES = ['admin', 'manager'];
const adminCount = (exceptId) => db.prepare("SELECT COUNT(*) n FROM managers WHERE COALESCE(role, 'admin') = 'admin' AND id != ?").get(Number(exceptId) || 0).n;

router.post('/', requireAdmin, (req, res) => {
  const { username, password, name } = req.body;
  const role = ROLES.includes(req.body.role) ? req.body.role : 'manager';
  if (!username || !password || !name) return res.status(400).json({ error: 'Username, password and name are required' });
  const hash = bcrypt.hashSync(password, 10);
  try {
    const result = db.prepare('INSERT INTO managers (username, password_hash, name, role) VALUES (?, ?, ?, ?)').run(username, hash, name, role);
    res.json({ id: result.lastInsertRowid });
  } catch (e) {
    const msg = e.message || '';
    if (msg.includes('UNIQUE') || msg.includes('unique')) {
      res.status(400).json({ error: 'Username already exists' });
    } else {
      res.status(400).json({ error: msg || 'Error creating manager' });
    }
  }
});

router.put('/:id', requireAdmin, (req, res) => {
  const { name, role } = req.body;
  if (name !== undefined && !name?.trim()) return res.status(400).json({ error: 'Name required' });
  if (role !== undefined && !ROLES.includes(role)) return res.status(400).json({ error: 'Role must be admin or manager' });
  if (role === 'manager' && adminCount(req.params.id) === 0) return res.status(400).json({ error: 'There must be at least one admin' });
  if (name !== undefined) db.prepare('UPDATE managers SET name=? WHERE id=?').run(name.trim(), req.params.id);
  if (role !== undefined) db.prepare('UPDATE managers SET role=? WHERE id=?').run(role, req.params.id);
  res.json({ ok: true });
});

router.put('/:id/password', requireAdmin, (req, res) => {
  const { password } = req.body;
  const hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE managers SET password_hash=? WHERE id=?').run(hash, req.params.id);
  res.json({ ok: true });
});

router.delete('/:id', requireAdmin, (req, res) => {
  const all = db.prepare('SELECT id FROM managers WHERE id != ?').all(req.params.id);
  if (all.length === 0) return res.status(400).json({ error: 'Cannot delete the last manager account' });
  if (adminCount(req.params.id) === 0) return res.status(400).json({ error: 'Cannot delete the last admin' });

  // Reassign all records from deleted manager to the current logged-in manager
  const reassignTo = req.manager.id !== parseInt(req.params.id) ? req.manager.id : all[0].id;

  db.exec('BEGIN');
  try {
    db.prepare('UPDATE qc_checks SET scheduled_by_id=? WHERE scheduled_by_id=?').run(reassignTo, req.params.id);
    db.prepare('UPDATE qc_checks SET assigned_to_id=? WHERE assigned_to_id=?').run(reassignTo, req.params.id);
    db.prepare('UPDATE training_sessions SET scheduled_by_id=? WHERE scheduled_by_id=?').run(reassignTo, req.params.id);
    db.prepare('UPDATE training_sessions SET assigned_to_id=? WHERE assigned_to_id=?').run(reassignTo, req.params.id);
    db.prepare('DELETE FROM managers WHERE id=?').run(req.params.id);
    db.exec('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    db.exec('ROLLBACK');
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
