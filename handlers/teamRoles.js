// ─── Bloo team badges ─────────────────────────────────────────────────────────
// Who is (or was) part of the Bloo team, for a badge on their rank card, a
// team row on their badge wall, a tag on their character sheet and a title
// they can pick. Team badges sit outside the economy's badge count.
//
// Two ways onto the team:
//   automatic  Developer = BOT_OWNERS, Economy Admin = the eco admin list,
//              Beta Tester = took part in the economy beta and still has the
//              beta role. The hourly sync below keeps these up to date.
//   by hand    b!team add @user <role> (bot owners), for Admin and Staff, or
//              to give any role to someone the sync can't see.
// Leaving (dropping off a source, or b!team remove) keeps the row with an
// end date: it then shows as "Former <role>" with its own icon. b!team forget
// deletes a row that was added by mistake.
import db from '../db.js';
import logger from '../utils/logger.js';

// Emblems are drawn by handlers/teamIcons.js (keyed by role). color/light:
// the role's colour on dark and light card themes. emoji: for text replies.
export const TEAM_ROLES = {
  developer: { label: 'Developer', emoji: '🛠️', icon: 'developer', color: '#a78bfa', light: '#7c3aed', title: 'Bloo Developer', order: 1, auto: true },
  admin: { label: 'Admin', emoji: '👑', icon: 'admin', color: '#f87171', light: '#dc2626', title: 'Bloo Admin', order: 2 },
  staff: { label: 'Staff', emoji: '🛡️', icon: 'staff', color: '#38bdf8', light: '#0284c7', title: 'Bloo Staff', order: 3 },
  eco_admin: { label: 'Economy Admin', emoji: '⚖️', icon: 'eco_admin', color: '#fbbf24', light: '#b45309', title: 'Bloo Economy Admin', order: 4, auto: true },
  beta: { label: 'Beta Tester', emoji: '🧪', icon: 'beta', color: '#2dd4bf', light: '#0d9488', title: 'Bloo Beta Tester', order: 5, auto: true },
};
// Former roles share one look (an hourglass, in slate) so they read as past
// at a glance; the label still says which role it was.
export const FORMER_EMOJI = '🕰️';
export const FORMER_STYLE = { color: '#94a3b8', light: '#64748b' };

// The founder (the first id in BOT_OWNERS) has been a developer since Bloo
// itself was made: its account creation time, read from Bloo's own user id.
// TEAM_FOUNDING_BOT_ID can point at another bot (a self-hosted copy).
const OFFICIAL_BLOO_ID = '1472435781846110256';
const SNOWFLAKE_EPOCH_MS = 1420070400000n;
function foundedAt() {
  const id = process.env.TEAM_FOUNDING_BOT_ID || OFFICIAL_BLOO_ID;
  try { return Number(((BigInt(id) >> 22n) + SNOWFLAKE_EPOCH_MS) / 1000n); } catch { return null; }
}
export const ROLE_ALIASES = { dev: 'developer', developer: 'developer', admin: 'admin', staff: 'staff', support: 'staff', mod: 'staff', ecoadmin: 'eco_admin', eco_admin: 'eco_admin', economy: 'eco_admin', beta: 'beta', tester: 'beta', betatester: 'beta' };

db.exec(`
  CREATE TABLE IF NOT EXISTS team_roles (
    user_id  TEXT    NOT NULL,
    role     TEXT    NOT NULL,
    source   TEXT    NOT NULL DEFAULT 'manual',   -- 'manual' or 'auto'
    since    INTEGER NOT NULL DEFAULT (unixepoch()),
    until    INTEGER,                              -- set when they leave: shown as Former
    added_by TEXT,
    PRIMARY KEY (user_id, role)
  );
`);

const q = {
  forUser: db.prepare(`SELECT * FROM team_roles WHERE user_id = ?`),
  all: db.prepare(`SELECT * FROM team_roles ORDER BY until IS NOT NULL, role, since`),
  activeAuto: db.prepare(`SELECT user_id FROM team_roles WHERE role = ? AND source = 'auto' AND until IS NULL`),
  upsert: db.prepare(`INSERT INTO team_roles (user_id, role, source, added_by) VALUES (@user, @role, @source, @by)
    ON CONFLICT(user_id, role) DO UPDATE SET until = NULL,
      source = CASE WHEN team_roles.source = 'manual' THEN 'manual' ELSE excluded.source END`),
  end: db.prepare(`UPDATE team_roles SET until = unixepoch() WHERE user_id = ? AND role = ? AND until IS NULL`),
  forget: db.prepare(`DELETE FROM team_roles WHERE user_id = ? AND role = ?`),
  backdate: db.prepare(`UPDATE team_roles SET since = ? WHERE user_id = ? AND role = 'developer' AND since > ?`),
};

const cache = new Map(); // userId -> { at, rows }
const clear = userId => (userId ? cache.delete(String(userId)) : cache.clear());

// A player's team roles, current ones first, each with its display details.
export function teamRoles(userId) {
  const id = String(userId ?? '');
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.rows;
  let rows = [];
  try { rows = q.forUser.all(id); } catch { rows = []; }
  const out = rows.filter(r => TEAM_ROLES[r.role]).map(r => {
    const def = TEAM_ROLES[r.role];
    const active = r.until == null;
    return {
      role: r.role, active, since: r.since, until: r.until, source: r.source,
      label: active ? def.label : `Former ${def.label}`,
      emoji: active ? def.emoji : FORMER_EMOJI,
      icon: r.role, // emblem key; teamIconSvg draws the silver half-laurel version when former
      color: active ? def.color : FORMER_STYLE.color,
      colorLight: active ? def.light : FORMER_STYLE.light,
      title: active ? def.title : `Former ${def.title}`,
      order: def.order,
    };
  }).sort((a, b) => (b.active - a.active) || a.order - b.order || (b.until ?? 0) - (a.until ?? 0));
  cache.set(id, { at: Date.now(), rows: out });
  if (cache.size > 5000) cache.delete(cache.keys().next().value);
  return out;
}
// The one to show where there's room for only one (rank card pill).
export const topTeamRole = userId => teamRoles(userId)[0] ?? null;

export function addTeamRole(userId, role, by) {
  if (!TEAM_ROLES[role]) return false;
  q.upsert.run({ user: String(userId), role, source: 'manual', by: by ?? null });
  clear(userId);
  return true;
}
export function endTeamRole(userId, role) { const n = q.end.run(String(userId), role).changes; clear(userId); return n > 0; }
export function forgetTeamRole(userId, role) { const n = q.forget.run(String(userId), role).changes; clear(userId); return n > 0; }
export const listTeam = () => q.all.all().filter(r => TEAM_ROLES[r.role]);

// ── Automatic roles ───────────────────────────────────────────────────────
function tableIds(sql) {
  try { return db.prepare(sql).all().map(r => String(r.user_id)); } catch { return []; }
}
const owners = () => (process.env.BOT_OWNERS ?? '').split(',').map(s => s.trim()).filter(Boolean);

async function currentFor(role) {
  if (role === 'developer') return owners();
  if (role === 'eco_admin') return tableIds(`SELECT user_id FROM eco_admins`);
  if (role === 'beta') {
    // Took part in the economy beta and still holds the beta role. Bot owners
    // are developers already, so they aren't counted as testers too.
    const took = tableIds(`SELECT user_id FROM eco_beta_participants`).filter(id => !owners().includes(id));
    if (!took.length) return [];
    const { isBetaTester, betaConfigured } = await import('./betaTesters.js');
    if (!betaConfigured()) return null; // can't tell: leave beta roles as they are
    const keep = [];
    for (const id of took) if (await isBetaTester(id)) keep.push(id);
    return keep;
  }
  return null;
}

export async function syncAutoRoles() {
  let changed = 0;
  for (const [role, def] of Object.entries(TEAM_ROLES)) {
    if (!def.auto) continue;
    let now;
    try { now = await currentFor(role); } catch (err) { logger.warn(`[TEAM] ${role} lookup failed: ${err.message}`); continue; }
    if (!now) continue;
    const want = new Set(now);
    db.transaction(() => {
      for (const id of want) { q.upsert.run({ user: id, role, source: 'auto', by: null }); }
      for (const { user_id } of q.activeAuto.all(role)) if (!want.has(String(user_id))) { q.end.run(user_id, role); changed++; }
    })();
  }
  const founder = owners()[0], since = foundedAt();
  if (founder && since) q.backdate.run(since, founder, since);
  clear();
  return changed;
}

export function startTeamRoleSync() {
  const tick = () => syncAutoRoles()
    .then(n => { if (n) logger.info(`[TEAM] ${n} team role(s) became former.`); })
    .catch(err => logger.warn('[TEAM] sync failed:', err.message));
  tick();
  setInterval(tick, 60 * 60_000).unref?.();
}
