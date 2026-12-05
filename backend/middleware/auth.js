const jwt = require('jsonwebtoken');

const SECRET = process.env.JWT_SECRET || 'lca-secret-2026';

function requireAuth(req, res, next) {
  const header = req.headers['authorization'];
  if (!header) return res.status(401).json({ error: 'No token' });
  const token = header.replace('Bearer ', '');
  try {
    req.manager = jwt.verify(token, SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function requireStaffAuth(req, res, next) {
  const header = req.headers['authorization'];
  if (!header) return res.status(401).json({ error: 'No token' });
  const token = header.replace('Bearer ', '');
  try {
    const payload = jwt.verify(token, SECRET);
    if (payload.role !== 'staff') return res.status(403).json({ error: 'Staff access only' });
    req.staffUser = payload;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// Role is read from the database on each request so a change takes effect immediately.
function roleOf(managerId) {
  const db = require('../db');
  const r = db.prepare('SELECT role FROM managers WHERE id = ?').get(managerId);
  return r && r.role === 'manager' ? 'manager' : 'admin';
}

// Use after requireAuth: only admins may continue.
function requireAdmin(req, res, next) {
  if (!req.manager || roleOf(req.manager.id) !== 'admin') return res.status(403).json({ error: 'Only admins can do this' });
  next();
}

module.exports = { requireAuth, requireStaffAuth, requireAdmin, roleOf, SECRET };
