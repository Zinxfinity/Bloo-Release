// ============================================================
//  handlers/contributors.js
//
//  People who helped shape Bloo: reported a bug that got fixed, or
//  suggested something that shipped. They get a 🏅 Contributor badge on
//  their rank and profile card and a line on the docs site's Contributors
//  page (public, served by dashboard/routes/community.js).
//
//  Added by bot owners with `b!contributor add`, from the dashboard
//  (Developer → Community), or automatically when a suggestion is marked
//  shipped (handlers/suggestions.js).
//
//  Optional Contributor role in the support server: set CONTRIBUTOR_ROLE_ID
//  (the server is VOTE_SUPPORT_GUILD_ID, same as the Supporter role). It's
//  given when someone is credited, taken away when their last credit is
//  removed, handed to anyone credited before it existed once on startup,
//  and given on join to people credited before they joined. Runs from both
//  the bot and the dashboard, so it uses plain REST, not the gateway client.
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS contributors (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL,
    name       TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('bug', 'idea', 'other')),
    note       TEXT,
    added_by   TEXT,
    added_at   INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_contributors_user ON contributors (user_id);
  -- Who currently has the Contributor role from Bloo, so startup only
  -- touches people who still need it.
  CREATE TABLE IF NOT EXISTS contributor_roles (
    user_id  TEXT PRIMARY KEY,
    given_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
`);

export const KINDS = { bug: 'Bug report', idea: 'Idea', other: 'Help' };

export class ContributorError extends Error {}

const q = {
  any:    db.prepare(`SELECT 1 FROM contributors WHERE user_id = ? LIMIT 1`),
  add:    db.prepare(`INSERT INTO contributors (user_id, name, kind, note, added_by) VALUES (?, ?, ?, ?, ?)`),
  del:    db.prepare(`DELETE FROM contributors WHERE id = ?`),
  all:    db.prepare(`SELECT * FROM contributors ORDER BY added_at DESC, id DESC`),
  rename: db.prepare(`UPDATE contributors SET name = ? WHERE user_id = ?`),
  byId:   db.prepare(`SELECT user_id FROM contributors WHERE id = ?`),
  people: db.prepare(`SELECT DISTINCT user_id FROM contributors`),
  given:  db.prepare(`SELECT 1 FROM contributor_roles WHERE user_id = ?`),
  mark:   db.prepare(`INSERT OR REPLACE INTO contributor_roles (user_id) VALUES (?)`),
  unmark: db.prepare(`DELETE FROM contributor_roles WHERE user_id = ?`),
};

// ── Contributor role ────────────────────────────────────────────────────────
const roleTarget = () => {
  const guild = process.env.VOTE_SUPPORT_GUILD_ID, role = process.env.CONTRIBUTOR_ROLE_ID;
  return guild && role ? { guild, role } : null;
};
export const contributorRoleGuild = () => roleTarget()?.guild ?? null;

import { restBase as apiBase } from '../config/instance.js';

// Returns 'done', 'not-member' (not in the support server yet), 'off' (no
// role set up) or 'failed'.
export async function setContributorRole(userId, give) {
  const t = roleTarget(), token = process.env.FLUXER_BOT_TOKEN;
  if (!t || !token) return 'off';
  const api = apiBase();
  try {
    const res = await fetch(`${api}/guilds/${t.guild}/members/${userId}/roles/${t.role}`, {
      method: give ? 'PUT' : 'DELETE',
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) { (give ? q.mark : q.unmark).run(String(userId)); return 'done'; }
    if (res.status === 404) { if (!give) q.unmark.run(String(userId)); return 'not-member'; }
    // 403 usually means Bloo's own role sits below the Contributor role.
    logger.warn(`[CONTRIB] Contributor role ${give ? 'give' : 'removal'} for ${userId} answered ${res.status}`);
    return 'failed';
  } catch (err) {
    logger.warn(`[CONTRIB] Contributor role ${give ? 'give' : 'removal'} for ${userId} failed: ${err.message}`);
    return 'failed';
  }
}

// Credited before the role existed, or while Bloo couldn't reach Fluxer:
// give it now, one person every 3 seconds, stopping at the first failure
// (a rate limit or a wrong role setup would only repeat).
export async function syncContributorRoles() {
  if (!roleTarget()) return;
  const todo = q.people.all().map(r => r.user_id).filter(id => !q.given.get(id));
  let given = 0;
  for (const id of todo) {
    const r = await setContributorRole(id, true);
    if (r === 'failed') break;
    if (r === 'done') given++;
    await new Promise(res => setTimeout(res, 3000));
  }
  if (given) logger.info(`[CONTRIB] Gave the Contributor role to ${given} existing contributor(s).`);
}

// Started from the bot's ready event. Waits a minute so it never adds to the
// burst of requests at boot, and doesn't hold up startup.
export function startContributorRoleSync() {
  setTimeout(() => syncContributorRoles().catch(err => logger.warn(`[CONTRIB] Role sync failed: ${err.message}`)), 60_000).unref?.();
}

// Someone credited before they joined the support server.
export async function onSupportServerJoin(userId) {
  if (!roleTarget() || !isContributor(userId) || q.given.get(String(userId))) return;
  await setContributorRole(userId, true);
}

export const isContributor = userId => !!(userId && q.any.get(String(userId)));

// Credits from a changelog entry are noted with the entry's title. They used
// to start with "Changelog: ", which the Contributors page showed as is; the
// page should only say what they helped with (2026-12-05). This strips the
// prefix from rows saved before then. Running it again changes nothing.
try { db.prepare(`UPDATE contributors SET note = substr(note, 12) WHERE note LIKE 'Changelog: %'`).run(); } catch { /* table not made yet */ }

// Whether this person is already credited for a changelog entry, matched on
// its title (and the old "Changelog: <title>" form, for a database this file
// hasn't migrated yet), so an entry never credits someone twice.
export function hasChangelogCredit(userId, title) {
  const t = String(title ?? '').trim().slice(0, 200).toLowerCase();
  return q.all.all().some(r => r.user_id === String(userId)
    && [t, `changelog: ${t}`.slice(0, 200)].includes(String(r.note ?? '').trim().toLowerCase()));
}

export function addContributor({ userId, name, kind = 'other', note = null }, by = null) {
  if (!/^\d{15,22}$/.test(String(userId ?? ''))) throw new ContributorError('That isn\'t a valid user ID.');
  if (!KINDS[kind]) throw new ContributorError('Kind must be bug, idea or other.');
  const cleanName = String(name ?? '').trim().slice(0, 64);
  if (!cleanName) throw new ContributorError('A name is needed for the Contributors page.');
  const cleanNote = note ? String(note).trim().slice(0, 200) || null : null;
  const id = q.add.run(String(userId), cleanName, kind, cleanNote, by).lastInsertRowid;
  // Keep one name per person, so the page doesn't list someone twice under
  // an old and a new username.
  q.rename.run(cleanName, String(userId));
  return { id: Number(id) };
}

// Credit someone and give them the role. The result says what happened
// with the role, so callers can tell the person crediting.
export async function creditContributor(entry, by = null) {
  const { id } = addContributor(entry, by);
  const role = await setContributorRole(String(entry.userId), true);
  return { id, role };
}

// One line for the command and dashboard to add after "Credited".
export const ROLE_NOTES = {
  done:         'They have the Contributor role now.',
  'not-member': 'They\'ll get the Contributor role when they join the support server.',
  failed:       'Couldn\'t give the Contributor role. Check Bloo\'s role sits above it in the support server.',
  off:          '',
};

export async function removeContribution(id) {
  const row = q.byId.get(Number(id));
  const removed = q.del.run(Number(id)).changes > 0;
  // Their last credit gone: take the role back.
  if (removed && row && !isContributor(row.user_id) && q.given.get(row.user_id)) {
    await setContributorRole(row.user_id, false);
  }
  return removed;
}

export const listContributions = () => q.all.all();

// The public view: one row per person, newest contribution first, with
// what they helped with. No user IDs leave the server.
export function publicContributors() {
  const people = new Map();
  for (const r of q.all.all()) {
    if (!people.has(r.user_id)) people.set(r.user_id, { name: r.name, since: r.added_at, items: [] });
    const p = people.get(r.user_id);
    p.since = Math.min(p.since, r.added_at);
    p.items.push({ kind: r.kind, label: KINDS[r.kind], note: r.note, at: r.added_at });
  }
  return [...people.values()];
}
