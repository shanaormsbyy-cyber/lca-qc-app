const LEVELS = ['not_started', 'introduced', 'practicing', 'competent'];

// 'competent' | 'reassess' | 'overdue' | 'in_progress'
function competencyStatus(c, today) {
  if (c.reassess_flag) return 'reassess';
  if (c.level === 'competent') return 'competent';
  if (c.due_date && c.due_date < today) return 'overdue';
  return 'in_progress';
}

// Insert the trainee×skill competency if missing; return its id either way.
function ensureCompetency(db, staffId, skillId, { required = 0, due_date = null } = {}) {
  const existing = db.prepare('SELECT id FROM competencies WHERE staff_id = ? AND skill_id = ?').get(staffId, skillId);
  if (existing) return existing.id;
  return Number(db.prepare('INSERT INTO competencies (staff_id, skill_id, required, due_date) VALUES (?, ?, ?, ?)')
    .run(staffId, skillId, required ? 1 : 0, due_date).lastInsertRowid);
}

// The one training-plan step for a skill: "Room — Skill" (or just the skill when it has no room).
function planStepTitle(db, skillId) {
  const k = db.prepare('SELECT k.name, r.name AS room FROM skills k LEFT JOIN competency_rooms r ON r.id = k.room_id WHERE k.id = ?').get(skillId);
  if (!k) return 'Skill practice';
  return k.room ? `${k.room} — ${k.name}` : k.name;
}

module.exports = { LEVELS, competencyStatus, ensureCompetency, planStepTitle };
