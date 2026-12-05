// Training Hub in the QC app starts with no content (skills, checklist, prompts, systems,
// caddy items are all added by the owner). Only default settings are created.
function seedSettings(db) {
  const setDefault = (key, value) => db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  setDefault('shadow_shift_count', '5');
  setDefault('competency_due_days', '14');
  // One-time: the old hidden default was 21 days; the standard is now 2 weeks.
  if (!db.prepare("SELECT 1 FROM settings WHERE key = 'competency_due_days_v14'").get()) {
    db.prepare("UPDATE settings SET value = '14' WHERE key = 'competency_due_days' AND value = '21'").run();
    setDefault('competency_due_days_v14', '1');
  }
  setDefault('shadow_method_system_ids', '[]');
  setDefault('caddy_photo', null);
}

module.exports = { seedSettings };
