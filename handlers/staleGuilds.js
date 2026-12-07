// ─── Data for servers Bloo has left ─────────────────────────────────────────
// Settings, XP and moderation rows used to stay forever after Bloo was
// removed from a server. This erases them, safely:
//   - Which servers Bloo is in comes from its own gateway connection, which
//     lists every one at login (servers in an outage arrive as "unavailable"
//     and still count as joined). No Fluxer request is made, so this can't
//     add to rate limits, and nothing is guessed from a failed lookup.
//   - A server missing from that list is only marked at first. Its data is
//     erased once it has been missing for GRACE_DAYS and is still missing,
//     so removing Bloo by mistake and adding it back keeps everything.
//   - If the list is less than half the size it was last time, something is
//     wrong with it, so the check skips that run.
//   - Economy data is per player and global, and join/leave statistics,
//     suggestions, feedback and bug reports are kept on purpose (see the
//     privacy page), so those tables are never touched.
// Runs 10 minutes after startup, then daily. scripts/cleanupStaleGuilds.mjs
// shows what's marked and can erase it by hand.
import db from '../db.js';
import logger from '../utils/logger.js';

export const GRACE_DAYS = 7;
const CHECK_EVERY_MS = 24 * 3600_000;
const FIRST_CHECK_MS = 10 * 60_000;
const KEEP_TABLES = new Set([
  'stale_guilds', 'guild_presence', 'guild_leaves', 'guild_onboarding',
  'suggestions', 'feedback', 'bug_reports',
  // Otherwise removing Bloo for a week would lift a blacklist.
  'blacklist_guilds',
  // The owner's Server Architect badge is theirs, like a Contributor credit;
  // they can remove it on the My Data page.
  'server_setup_complete',
]);

db.exec(`
  CREATE TABLE IF NOT EXISTS stale_guilds (
    guild_id      TEXT    PRIMARY KEY,
    missing_since INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stale_guilds_meta (
    key   TEXT    PRIMARY KEY,
    value INTEGER NOT NULL
  );
`);

const q = {
  mark:     db.prepare(`INSERT OR IGNORE INTO stale_guilds (guild_id, missing_since) VALUES (?, unixepoch())`),
  unmark:   db.prepare(`DELETE FROM stale_guilds WHERE guild_id = ?`),
  marked:   db.prepare(`SELECT guild_id, missing_since FROM stale_guilds ORDER BY missing_since`),
  getMeta:  db.prepare(`SELECT value FROM stale_guilds_meta WHERE key = ?`),
  setMeta:  db.prepare(`INSERT OR REPLACE INTO stale_guilds_meta (key, value) VALUES (?, ?)`),
};

export function guildScopedTables() {
  return db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()
    .map(r => r.name)
    .filter(name => !KEEP_TABLES.has(name) && !name.startsWith('eco_'))
    .filter(name => db.prepare(`PRAGMA table_info(${name})`).all().some(c => c.name === 'guild_id'));
}

// Only real Fluxer server ids. Some tables put other things in guild_id:
// reminders made on the dashboard use 'dashboard', and those must never be
// treated as a server Bloo left.
const SERVER_ID = /^\d{17,20}$/;

function storedGuildIds(tables) {
  const ids = new Set();
  for (const t of tables) {
    for (const r of db.prepare(`SELECT DISTINCT guild_id FROM ${t} WHERE guild_id IS NOT NULL`).all()) {
      if (SERVER_ID.test(String(r.guild_id))) ids.add(String(r.guild_id));
    }
  }
  return ids;
}

// Erases one server's rows from every server-scoped table. Returns rows removed.
export function eraseGuild(guildId, tables = guildScopedTables()) {
  let rows = 0;
  db.transaction(() => {
    for (const t of tables) rows += db.prepare(`DELETE FROM ${t} WHERE guild_id = ?`).run(guildId).changes;
    q.unmark.run(guildId);
  })();
  return rows;
}

export function markedGuilds() {
  const now = Math.floor(Date.now() / 1000);
  return q.marked.all().map(r => ({ ...r, days: (now - r.missing_since) / 86400 }));
}

// For checking the marks before anything is erased: how many Bloo has its
// own record of leaving (guild_leaves), and which tables hold their data.
export function markedReport() {
  const marked = markedGuilds();
  const ids = new Set(marked.map(g => g.guild_id));
  let recordedLeave = 0;
  try {
    const left = new Set(db.prepare('SELECT DISTINCT guild_id FROM guild_leaves').all().map(r => String(r.guild_id)));
    for (const id of ids) if (left.has(id)) recordedLeave++;
  } catch { /* no guild_leaves table yet */ }
  const byTable = [];
  for (const t of guildScopedTables()) {
    let n = 0;
    for (const r of db.prepare(`SELECT DISTINCT guild_id FROM ${t} WHERE guild_id IS NOT NULL`).all()) if (ids.has(String(r.guild_id))) n++;
    if (n) byTable.push({ table: t, servers: n });
  }
  byTable.sort((a, b) => b.servers - a.servers);
  return { marked: marked.length, recordedLeave, byTable };
}

// One pass: compare stored servers with the gateway's list, mark the newly
// missing, unmark any that are back, erase the ones past the grace period.
export function checkStaleGuilds(client) {
  const live = new Set([...(client.guilds?.keys?.() ?? [])].map(String));
  const last = q.getMeta.get('live_count')?.value ?? 0;
  if (!live.size || (last && live.size < last * 0.5)) {
    logger.warn(`[STALE] Gateway lists ${live.size} server(s), last check had ${last}. Skipping this check rather than trusting a short list.`);
    return null;
  }
  q.setMeta.run('live_count', live.size);

  const tables = guildScopedTables();
  const stored = storedGuildIds(tables);
  for (const { guild_id } of q.marked.all()) if (live.has(guild_id) || !SERVER_ID.test(guild_id)) q.unmark.run(guild_id);
  let newlyMissing = 0;
  for (const id of stored) if (!live.has(id) && q.mark.run(id).changes) newlyMissing++;

  let erased = 0, rows = 0;
  for (const g of markedGuilds()) {
    if (g.days < GRACE_DAYS || live.has(g.guild_id)) continue;
    rows += eraseGuild(g.guild_id, tables);
    erased++;
  }
  const waiting = q.marked.all().length;
  logger.info(`[STALE] ${live.size} server(s) joined. ${newlyMissing} newly missing, ${waiting} waiting out the ${GRACE_DAYS}-day grace, ${erased} erased (${rows} row(s)).`);
  return { live: live.size, newlyMissing, waiting, erased, rows };
}

let _timer = null;
export function startStaleGuildCheck(client) {
  if (_timer) return;
  const run = () => { try { checkStaleGuilds(client); } catch (err) { logger.warn(`[STALE] Check failed: ${err.message}`); } };
  setTimeout(run, FIRST_CHECK_MS).unref?.();
  _timer = setInterval(run, CHECK_EVERY_MS);
  _timer.unref?.();
}
