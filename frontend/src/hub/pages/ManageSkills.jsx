import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowUp, ArrowDown, Trash2, Plus, ChevronDown, ChevronRight, Pencil } from 'lucide-react';
import api, { errMsg } from '../api';
import useLoad from '../hooks/useLoad';
import { PageTitle, Panel, Icon, Loading, EmptyState } from '../components/ui';
import useIsAdmin from '../lib/useIsAdmin';

const ICONS = ['bath', 'bed-double', 'cooking-pot', 'sofa', 'washing-machine', 'sparkles', 'flask-conical', 'spray-can', 'badge-check',
  'door-open', 'shirt', 'trash-2', 'wind', 'droplets', 'brush', 'shield-check', 'clock', 'star'];

function ListEditor({ items, onChange, placeholder, withNotes }) {
  const set = (i, patch) => onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div>
      {items.map((it, i) => (
        <div key={i} className="editor-row">
          <div className="grow">
            <input className="form-input" value={it.title} placeholder={placeholder} onChange={e => set(i, { title: e.target.value })} />
            {withNotes && <input className="form-input mt-4" value={it.notes || ''} placeholder="Notes (optional)" onChange={e => set(i, { notes: e.target.value })} />}
          </div>
          <button className="icon-btn danger" onClick={() => onChange(items.filter((_, j) => j !== i))}><Trash2 size={14} /></button>
        </div>
      ))}
      <button className="btn btn-ghost btn-sm" onClick={() => onChange([...items, { title: '', notes: '' }])}><Plus size={14} /> Add</button>
    </div>
  );
}

function SkillEditor({ skill, rooms, onDone }) {
  const [form, setForm] = useState({
    name: skill.name, icon: skill.icon || 'badge-check', room_id: skill.room_id || '', required: !!skill.required,
    criteria: skill.criteria.map(c => ({ title: c.text })),
  });
  const [error, setError] = useState('');
  // "Required" is one setting shown in two places (the skill's header and this form): keep them in step
  // and save it straight away, like the header tick.
  useEffect(() => { setForm(f => ({ ...f, required: !!skill.required })); }, [skill.required]);
  const setRequired = async (v) => {
    setForm(f => ({ ...f, required: v }));
    try { await api.put(`/skills/${skill.id}`, { required: v ? 1 : 0 }); } catch (e) { setError(errMsg(e)); }
  };
  const save = async () => {
    try {
      await api.put(`/skills/${skill.id}`, {
        name: form.name, icon: form.icon, room_id: form.room_id ? Number(form.room_id) : null, required: form.required ? 1 : 0, archived: skill.archived,
        criteria: form.criteria.map(c => c.title),
      });
      onDone();
    } catch (e) { setError(errMsg(e)); }
  };
  return (
    <div className="mt-16">
      <div className="form-row">
        <div className="form-group"><label className="form-label">Name</label><input className="form-input" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></div>
        <div className="form-group"><label className="form-label">Room</label>
          <select className="form-select" value={form.room_id} onChange={e => setForm({ ...form, room_id: e.target.value })}>
            <option value="">Other (no room)</option>
            {rooms.map(r => <option key={r.id} value={r.id}>{r.name}{r.archived ? ' (archived)' : ''}</option>)}
          </select>
        </div>
      </div>
      <div className="form-group">
        <label className="form-label">Icon</label>
        <div className="row-gap">
          {ICONS.map(n => (
            <button key={n} className={`icon-btn${form.icon === n ? ' active-icon' : ''}`} style={form.icon === n ? { borderColor: 'var(--cyan)', color: 'var(--cyan)' } : undefined} onClick={() => setForm({ ...form, icon: n })}><Icon name={n} size={16} /></button>
          ))}
        </div>
      </div>
      <label className="check-row mb-4"><input type="checkbox" checked={form.required} onChange={e => setRequired(e.target.checked)} /><span><b>Required for sign-off</b> — every new hire gets this skill</span></label>
      <div className="form-group"><label className="form-label">Assessment criteria</label>
        <ListEditor items={form.criteria} onChange={v => setForm({ ...form, criteria: v })} placeholder="e.g. No streaks on glass" /></div>
      {error && <div className="form-error">{error}</div>}
      <div className="row-gap"><button className="btn btn-primary btn-sm" onClick={save}>Save skill</button><button className="btn btn-ghost btn-sm" onClick={onDone}>Cancel</button></div>
    </div>
  );
}

// "+ Add skill" box inside a room (or "Other").
function AddSkill({ roomId, onAdded }) {
  const [name, setName] = useState('');
  const add = async () => {
    if (!name.trim()) return;
    const r = await api.post('/skills', { name: name.trim(), room_id: roomId || null });
    setName(''); onAdded(r.data.id);
  };
  return (
    <div className="row-gap mt-16">
      <input className="form-input" style={{ maxWidth: 320 }} placeholder="New skill, e.g. Toilet cleaning" value={name} onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()} />
      <button className="btn btn-secondary btn-sm" onClick={add} disabled={!name.trim()}><Plus size={14} /> Add skill</button>
    </div>
  );
}

// Standard due date for competencies: N days after a trainee is onboarded. Trainers can still change it per trainee.
function DueDaysSetting() {
  const [days, setDays] = useState('');
  const [saved, setSaved] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { api.get('/settings').then(r => { setDays(String(r.data.competency_due_days)); setSaved(String(r.data.competency_due_days)); }).catch(() => {}); }, []);
  const save = async () => {
    if (days === saved) return;
    try { await api.put('/settings', { competency_due_days: Number(days) }); setSaved(days); setErr(''); }
    catch (e) { setErr(errMsg(e)); setDays(saved); }
  };
  return (
    <Panel className="mb-4">
      <div className="row-gap">
        <Icon name="calendar-clock" size={18} style={{ color: 'var(--cyan)' }} />
        <span className="strong small">Standard due date:</span>
        <input type="number" min="1" max="365" className="form-input" style={{ width: 80 }} value={days} onChange={e => setDays(e.target.value)} onBlur={save} onKeyDown={e => e.key === 'Enter' && e.target.blur()} />
        <span className="small">days after a trainee is onboarded</span>
        <span className="muted small grow">Trainers can still change it for any trainee.</span>
        {err && <span className="form-error">{err}</span>}
      </div>
    </Panel>
  );
}

export default function ManageSkills() {
  if (!useIsAdmin()) return <Panel><EmptyState icon="lock" text="Only admins can change rooms and skills." /></Panel>;
  return <ManageSkillsAdmin />;
}

function ManageSkillsAdmin() {
  const navigate = useNavigate();
  const [skills, reloadSkills] = useLoad(() => api.get('/skills?include_archived=1').then(r => r.data));
  const [rooms, reloadRooms] = useLoad(() => api.get('/skills/rooms?include_archived=1').then(r => r.data));
  const [open, setOpen] = useState(null);
  const [newRoom, setNewRoom] = useState('');
  const [error, setError] = useState('');
  if (!skills || !rooms) return <Loading />;
  const reload = () => Promise.all([reloadSkills(), reloadRooms()]);

  const activeRooms = rooms.filter(r => !r.archived);
  const archivedRooms = rooms.filter(r => r.archived);
  const activeSkills = skills.filter(s => !s.archived);
  const archivedSkills = skills.filter(s => s.archived);
  const inRoom = id => activeSkills.filter(s => (s.room_id || null) === id);
  const roomIds = new Set(rooms.map(r => r.id));
  const other = activeSkills.filter(s => !s.room_id || !roomIds.has(s.room_id));

  // Swap a skill with its neighbour inside the same room, keeping everything else in place.
  const moveSkill = async (list, i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    const ids = skills.map(s => s.id);
    const a = ids.indexOf(list[i].id), b = ids.indexOf(list[j].id);
    [ids[a], ids[b]] = [ids[b], ids[a]];
    await api.put('/skills/order', { ids });
  };
  const moveRoom = async (i, dir) => {
    const ids = activeRooms.map(r => r.id); const j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    await api.put('/skills/rooms/order', { ids: [...ids, ...archivedRooms.map(r => r.id)] });
  };
  const addRoom = async () => {
    if (!newRoom.trim()) return;
    try { await api.post('/skills/rooms', { name: newRoom.trim() }); setNewRoom(''); setError(''); reload(); } catch (e) { setError(errMsg(e)); }
  };
  const renameRoom = async (r) => {
    const name = window.prompt('Rename room', r.name);
    if (name == null || !name.trim() || name.trim() === r.name) return;
    try { await api.put(`/skills/rooms/${r.id}`, { name: name.trim() }); } catch (e) { setError(errMsg(e)); }
  };
  const archiveRoom = (r, v) => api.put(`/skills/rooms/${r.id}`, { archived: v });
  const deleteRoom = async (r) => {
    const n = skills.filter(s => s.room_id === r.id).length;
    if (!window.confirm(`Delete the room "${r.name}"?${n ? `\n\nIts ${n} skill${n === 1 ? '' : 's'} will move to "Other" — they are not deleted.` : ''}`)) return;
    try { await api.delete(`/skills/rooms/${r.id}`); } catch (e) { setError(errMsg(e)); }
  };
  const toggleRequired = (s) => api.put(`/skills/${s.id}`, { required: s.required ? 0 : 1 });
  const setArchived = (s, v) => api.put(`/skills/${s.id}`, { archived: v });
  const remove = async (s) => {
    if (!window.confirm(`Delete "${s.name}"?`)) return;
    try { await api.delete(`/skills/${s.id}`); setError(''); } catch (e) { setError(errMsg(e)); }
  };
  const added = async (id) => { await reload(); setOpen(id); };

  const card = (s, i, list) => (
    <div key={s.id} className="group-box">
      <div className="group-head" onClick={() => setOpen(open === s.id ? null : s.id)}>
        {open === s.id ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        <Icon name={s.icon} size={20} style={{ color: 'var(--cyan)' }} />
        <div className="grow"><div className="strong">{s.name}</div><div className="muted small">{s.criteria.length} assessment criteria{s.archived && s.room_name ? ` · ${s.room_name}` : ''}</div></div>
        <div className="row-gap" onClick={e => e.stopPropagation()}>
          {!s.archived && (
            <label className="check-row" style={{ padding: 0 }}><input type="checkbox" checked={!!s.required} onChange={() => toggleRequired(s)} /><span className="small">Required</span></label>
          )}
          {!s.archived && list && <>
            <button className="icon-btn" onClick={() => moveSkill(list, i, -1)} disabled={i === 0}><ArrowUp size={14} /></button>
            <button className="icon-btn" onClick={() => moveSkill(list, i, 1)} disabled={i === list.length - 1}><ArrowDown size={14} /></button>
          </>}
          <button className="btn btn-ghost btn-sm" onClick={() => setArchived(s, s.archived ? 0 : 1)}>{s.archived ? 'Restore' : 'Archive'}</button>
          <button className="icon-btn danger" onClick={() => remove(s)}><Trash2 size={14} /></button>
        </div>
      </div>
      {open === s.id && <div className="group-body"><SkillEditor skill={s} rooms={rooms} onDone={() => setOpen(null)} /></div>}
    </div>
  );

  return (
    <div>
      <PageTitle title="Manage Rooms & Skills" sub="Group skills by room (e.g. Bathroom → Toilet cleaning, Shower cleaning). Adding a skill to a training plan adds one step for it.">
        <button className="btn btn-ghost" onClick={() => navigate('/training-hub/competencies')}>← Back to Competencies</button>
      </PageTitle>
      <div className="notice notice-cyan mb-4"><Icon name="info" /><div>Changes apply to new trainees only. Trainers can still add or remove skills for an individual trainee from their profile.</div></div>
      {error && <div className="notice notice-amber mb-4"><Icon name="alert-triangle" /><div>{error}</div></div>}
      <DueDaysSetting />

      <Panel className="mb-4">
        <div className="row-gap">
          <input className="form-input" style={{ maxWidth: 320 }} placeholder="New room, e.g. Bathroom" value={newRoom} onChange={e => setNewRoom(e.target.value)} onKeyDown={e => e.key === 'Enter' && addRoom()} />
          <button className="btn btn-primary btn-sm" onClick={addRoom} disabled={!newRoom.trim()}><Plus size={14} /> Add room</button>
        </div>
      </Panel>

      {activeRooms.length === 0 && other.length === 0 && <Panel><EmptyState icon="door-open" text="No rooms yet. Add a room above, then add its skills." /></Panel>}

      {activeRooms.map((r, ri) => {
        const list = inRoom(r.id);
        return (
          <Panel key={r.id} className="mb-4" title={`${r.name} (${list.length})`} icon={r.icon || 'door-open'} right={
            <div className="row-gap">
              <button className="icon-btn" title="Move room up" onClick={() => moveRoom(ri, -1)} disabled={ri === 0}><ArrowUp size={14} /></button>
              <button className="icon-btn" title="Move room down" onClick={() => moveRoom(ri, 1)} disabled={ri === activeRooms.length - 1}><ArrowDown size={14} /></button>
              <button className="btn btn-ghost btn-sm" onClick={() => renameRoom(r)}><Pencil size={13} /> Rename</button>
              <button className="btn btn-ghost btn-sm" onClick={() => archiveRoom(r, 1)}>Archive</button>
              <button className="icon-btn danger" title="Delete room" onClick={() => deleteRoom(r)}><Trash2 size={14} /></button>
            </div>}>
            {list.length === 0 && <p className="muted small">No skills in this room yet.</p>}
            {list.map((s, i) => card(s, i, list))}
            <AddSkill roomId={r.id} onAdded={added} />
          </Panel>
        );
      })}

      {other.length > 0 && (
        <Panel className="mb-4" title={`Other (${other.length})`} icon="award">
          <p className="muted small mb-4">Skills not in a room. Open one and pick a Room to move it.</p>
          {other.map((s, i) => card(s, i, other))}
          <AddSkill roomId={null} onAdded={added} />
        </Panel>
      )}

      {(archivedRooms.length > 0 || archivedSkills.length > 0) && (
        <Panel className="mt-16" title="Archived" icon="archive">
          {archivedRooms.map(r => (
            <div key={r.id} className="list-row">
              <Icon name={r.icon || 'door-open'} size={18} className="muted" />
              <span className="grow strong small">{r.name} <span className="muted">· room · {skills.filter(s => s.room_id === r.id).length} skills</span></span>
              <button className="btn btn-ghost btn-sm" onClick={() => archiveRoom(r, 0)}>Restore</button>
              <button className="icon-btn danger" onClick={() => deleteRoom(r)}><Trash2 size={14} /></button>
            </div>
          ))}
          {archivedSkills.map(s => card(s, 0, null))}
        </Panel>
      )}
    </div>
  );
}
