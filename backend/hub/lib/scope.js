// "Company wide" vs "My trainees only": the browser sends X-Hub-Scope: mine for the latter.
// A trainee is "mine" when I'm their onboarding trainer, the trainer on one of their open plans,
// or the mentor on their (not yet signed-off) shadow period.

function myStaffIds(db, managerId) {
  const rows = db.prepare(`
    SELECT staff_id FROM onboardings WHERE status = 'active' AND is_baseline = 0 AND trainer_id = ?
    UNION SELECT staff_id FROM plans WHERE is_template = 0 AND status IN ('active', 'draft') AND trainer_id = ? AND staff_id IS NOT NULL
    UNION SELECT staff_id FROM shadow_periods WHERE status != 'signed_off' AND mentor_id = ?`).all(managerId, managerId, managerId);
  return new Set(rows.map(r => r.staff_id));
}

// Set of staff ids to limit to, or null for company wide.
function scopeIds(db, req) {
  return req.get('X-Hub-Scope') === 'mine' ? myStaffIds(db, req.manager.id) : null;
}

// SQL fragment (starting with AND) limiting `col` to the scoped staff; ['', []] when company wide.
function idsSql(ids, col) {
  if (!ids) return ['', []];
  if (!ids.size) return [' AND 0', []];
  const a = [...ids];
  return [` AND ${col} IN (${a.map(() => '?').join(',')})`, a];
}

const inScope = (ids, staffId) => !ids || ids.has(staffId);

module.exports = { myStaffIds, scopeIds, idsSql, inScope };
