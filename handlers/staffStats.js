// ============================================================
//  handlers/staffStats.js
//
//  What each staff member has handled over the last 7, 30 or 90 days:
//  mod cases (by kind), warnings, tickets closed and settings changes.
//  Counted from records Bloo already keeps; nothing new is stored.
//  Settings changes only go back 30 days, since that history is pruned.
//
//  Admins see the whole team (dashboard Staff Activity, b!staffstats);
//  everyone else only sees their own line. The callers check that.
// ============================================================

import db from '../db.js';

export const PERIODS = [7, 30, 90];

const all = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch { return []; } };

function kindOf(action) {
  const a = String(action ?? '').toLowerCase();
  if (a.includes('unban')) return 'other';
  if (a.includes('ban')) return 'bans';
  if (a.includes('kick')) return 'kicks';
  if (a === 'timeout' || a === 'mute' || a.includes('timed out')) return 'timeouts';
  if (a === 'note') return 'notes';
  return 'other';
}

// [{ user_id, cases, bans, kicks, timeouts, notes, other, warnings, tickets, changes, total, last }]
// sorted by total, busiest first. onlyUserId limits it to one person.
export function staffStats(guildId, days = 30, { onlyUserId = null } = {}) {
  const d = PERIODS.includes(Number(days)) ? Number(days) : 30;
  const sinceS = Math.floor(Date.now() / 1000) - d * 86400;
  const sinceMs = sinceS * 1000;
  const people = new Map();
  const get = id => {
    if (!people.has(id)) people.set(id, { user_id: id, cases: 0, bans: 0, kicks: 0, timeouts: 0, notes: 0, other: 0, warnings: 0, tickets: 0, changes: 0, total: 0, last: 0 });
    return people.get(id);
  };
  const seen = (p, s) => { if (s > p.last) p.last = s; };

  // Older case rows are in milliseconds, newer in seconds; both are matched.
  for (const r of all(`SELECT executor_id, action, created_at FROM modlog_cases
      WHERE guild_id = ? AND executor_id IS NOT NULL AND ((created_at >= ? AND created_at < 100000000000) OR created_at >= ?)`, guildId, sinceS, sinceMs)) {
    const p = get(String(r.executor_id));
    p.cases++; p[kindOf(r.action)]++;
    seen(p, r.created_at > 1e11 ? Math.floor(r.created_at / 1000) : r.created_at);
  }
  for (const r of all('SELECT executor_id, created_at FROM warnings WHERE guild_id = ? AND executor_id IS NOT NULL AND created_at >= ?', guildId, sinceS)) {
    const p = get(String(r.executor_id)); p.warnings++; seen(p, r.created_at);
  }
  for (const r of all('SELECT closed_by, closed_at FROM ticket_cases WHERE guild_id = ? AND closed_by IS NOT NULL AND closed_at >= ?', guildId, sinceS)) {
    const p = get(String(r.closed_by)); p.tickets++; seen(p, r.closed_at);
  }
  for (const r of all("SELECT actor_id, created_at FROM config_changes WHERE guild_id = ? AND source != 'revert' AND created_at >= ?", guildId, sinceS)) {
    const p = get(String(r.actor_id)); p.changes++; seen(p, r.created_at);
  }

  let rows = [...people.values()].filter(p => /^\d{5,25}$/.test(p.user_id));
  for (const p of rows) p.total = p.cases + p.warnings + p.tickets + p.changes;
  if (onlyUserId) rows = rows.filter(p => p.user_id === String(onlyUserId));
  return { days: d, rows: rows.sort((a, b) => b.total - a.total || b.last - a.last) };
}
