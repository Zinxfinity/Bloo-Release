// ============================================================
//  handlers/setupMilestones.js
//
//  Setup progress: the core features a server should have working, shown as
//  a progress bar on the dashboard overview and a line in b!health. When
//  every step is done and the health check finds nothing broken, the
//  server's owner gets the 🏛️ Server Architect badge on their rank card,
//  for good (finishing it once is the achievement; later changes don't take
//  it away).
//
//  Steps are read from saved settings only, no Fluxer requests. "Nothing
//  broken" comes from the health check the caller already ran.
// ============================================================

import db from '../db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS server_setup_complete (
    guild_id      TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL,
    completed_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_setup_complete_owner ON server_setup_complete (owner_id);
`);

const row = (sql, ...a) => { try { return db.prepare(sql).get(...a) ?? null; } catch { return null; } };
const on = v => Number(v) === 1;

// [{ id, label, done, page, command }]. `broken` is the health check's
// error count, or null when it hasn't run.
export function setupSteps(guildId, { broken = null, prefix = 'b!' } = {}) {
  const gs = row('SELECT modlog_channel_id FROM guild_settings WHERE guild_id = ?', guildId);
  const am = row('SELECT enabled FROM automod_config WHERE guild_id = ?', guildId);
  const wc = row('SELECT welcome_enabled, welcome_channel_id, welcome_card FROM welcome_config WHERE guild_id = ?', guildId);
  const ar = row('SELECT enabled FROM antiraid_config WHERE guild_id = ?', guildId);
  const tk = row('SELECT channel_id FROM ticket_config WHERE guild_id = ?', guildId);
  const xp = row('SELECT enabled FROM xp_config WHERE guild_id = ?', guildId);
  const sb = row('SELECT enabled, channel_id FROM starboard_config WHERE guild_id = ?', guildId);
  const steps = [
    { id: 'modlog', label: 'Mod log channel', done: !!gs?.modlog_channel_id, page: 'modlog', command: `${prefix}modlog cases #mod-log` },
    { id: 'automod', label: 'Automod on', done: on(am?.enabled), page: 'settings-automod', command: `${prefix}automod on` },
    { id: 'welcome', label: 'Welcome new members', done: !!wc?.welcome_channel_id && on(wc.welcome_enabled), page: 'settings-welcome', command: `${prefix}welcome channel #welcome` },
    { id: 'verify', label: 'Verification or anti-raid', done: on(ar?.enabled), page: 'settings-antiraid', command: `${prefix}antiraid on` },
    { id: 'tickets', label: 'Ticket panel', done: !!tk?.channel_id, page: 'tickets', command: `${prefix}ticket setup` },
    { id: 'community', label: 'XP levels or a starboard', done: on(xp?.enabled) || (on(sb?.enabled) && !!sb?.channel_id), page: 'xpmanager', command: `${prefix}xp config enabled on` },
    { id: 'healthy', label: 'Nothing broken', done: broken === 0, page: 'health', command: `${prefix}health` },
  ];
  return steps;
}

export function architectOf(guildId) {
  return row('SELECT owner_id, completed_at FROM server_setup_complete WHERE guild_id = ?', guildId);
}

// True if this user has finished setting up any server they owned.
export function isServerArchitect(userId) {
  return !!row('SELECT 1 FROM server_setup_complete WHERE owner_id = ? LIMIT 1', String(userId));
}

// Works out progress and, the first time every step is done, records the
// owner's badge. Returns { steps, done, total, complete, justCompleted }.
export function setupProgress(guildId, { broken = null, prefix = 'b!' } = {}) {
  const steps = setupSteps(guildId, { broken, prefix });
  const done = steps.filter(s => s.done).length;
  const complete = done === steps.length;
  let justCompleted = false;
  if (complete && !architectOf(guildId)) {
    const owner = row('SELECT user_id FROM staff_guild_owners WHERE guild_id = ?', guildId)?.user_id;
    if (owner) {
      try {
        justCompleted = db.prepare('INSERT OR IGNORE INTO server_setup_complete (guild_id, owner_id, completed_at) VALUES (?, ?, ?)')
          .run(guildId, owner, Math.floor(Date.now() / 1000)).changes > 0;
      } catch { /* try again next check */ }
    }
  }
  return { steps, done, total: steps.length, complete, justCompleted, completedAt: architectOf(guildId)?.completed_at ?? null };
}
