// ─── Reaction role changes that outlast a rate limit ────────────────────────
// When utils/fluxerGuard.js has a Fluxer route paused, a reaction role change
// would otherwise just fail and the click would be lost. changeRole() keeps
// it instead and applies it once that route is allowed again, checked every
// 15s. The newest click wins per member and role, so clicking twice during a
// pause ends where the second click meant to. Kept in memory: a restart
// drops the queue, and anything older than 2 hours is dropped as stale.
import { getMemberRoleIds } from '../config/guildPermissions.js';
import { pauseRemainingMs, routeKey } from '../utils/fluxerGuard.js';
import logger from '../utils/logger.js';
import db from '../db.js';
import { isPermissionError } from './permissionGuard.js';
import { sendServerNotice, clearServerNotice } from './serverNotices.js';

// ─── Locked roles ────────────────────────────────────────────────────────────
// When Fluxer refuses a role change for permissions (Bloo's role sits below
// that role, or Bloo lacks Manage Roles), the role is locked for that server:
// the owner is told once (DM, dashboard notice and notification webhook) and
// one log line is written. While locked, changes to that role are skipped
// without calling Fluxer or logging. Every 10 minutes the next change is
// tried for real; if it works the role unlocks and the notice is cleared.
// Before this, a broken role menu logged a warning on every single click.
db.exec(`CREATE TABLE IF NOT EXISTS role_locks (
  guild_id   TEXT NOT NULL,
  role_id    TEXT NOT NULL,
  locked_at  INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, role_id)
)`);
const RECHECK_MS = 10 * 60_000;
const lockQ = {
  get:    db.prepare('SELECT locked_at, checked_at FROM role_locks WHERE guild_id = ? AND role_id = ?'),
  add:    db.prepare('INSERT OR IGNORE INTO role_locks (guild_id, role_id, locked_at, checked_at) VALUES (?, ?, ?, ?)'),
  touch:  db.prepare('UPDATE role_locks SET checked_at = ? WHERE guild_id = ? AND role_id = ?'),
  remove: db.prepare('DELETE FROM role_locks WHERE guild_id = ? AND role_id = ?'),
  list:   db.prepare('SELECT role_id, locked_at FROM role_locks WHERE guild_id = ?'),
};
export const lockedRoles = guildId => lockQ.list.all(guildId);
const noticeKey = roleId => `role-locked:${roleId}`;

async function lockRole(client, guildId, roleId, err) {
  if (lockQ.get.get(guildId, roleId)) { lockQ.touch.run(Date.now(), guildId, roleId); return; }
  lockQ.add.run(guildId, roleId, Date.now(), Date.now());
  logger.warn(`[ROLES] Locked role ${roleId} in ${guildId}: Fluxer refused a role change (${err?.message ?? 'permissions'}). The owner was told; retrying every 10 min.`);
  const P = process.env.PREFIX ?? 'b!';
  await sendServerNotice(client, {
    guildId,
    key: noticeKey(roleId),
    type: 'info',
    title: "Bloo can't give out a role",
    body: `Fluxer refused when Bloo tried to add or remove <@&${roleId}>. Bloo needs the **Manage Roles** permission, and Bloo's own role must sit **above** <@&${roleId}> in Server Settings → Roles.\n\n` +
      `Until that's fixed, Bloo stops trying to hand out this role (reaction roles, role menus, auto-role and level rewards), so nothing else breaks. It checks again by itself every 10 minutes when someone uses it, and this notice clears once it works. Use \`${P}rr list\` or \`${P}rolemenu list\` to see where the role is used.`,
  }).catch(() => {});
}

function unlockRole(guildId, roleId) {
  if (!lockQ.remove.run(guildId, roleId).changes) return;
  logger.info(`[ROLES] Unlocked role ${roleId} in ${guildId}: role changes work again.`);
  try { clearServerNotice(guildId, noticeKey(roleId)); } catch { /* best effort */ }
}

const FLUSH_EVERY_MS = 15_000;
const MAX_AGE_MS     = 2 * 3600_000;

const pending = new Map(); // `${guildId}:${userId}:${roleId}` -> { guildId, userId, roleId, add, at }
let timer = null;

const rolePath = (c) => `/guilds/${c.guildId}/members/${c.userId}/roles/${c.roleId}`;

// The member's role ids: from the gateway event when it carried the member,
// otherwise one lookup. null when neither works, so callers can leave things
// alone instead of guessing (guessing "doesn't have it" turned a remove into
// an add whenever the lookup failed).
export async function memberRoleIds(client, member, guildId, userId) {
  const r = member?.roles;
  if (r && (r.roleIds || r.cache?.keys || Array.isArray(r))) return getMemberRoleIds(member);
  const fetched = await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
  return Array.isArray(fetched?.roles) ? fetched.roles : null;
}

// Adds or removes a role now, or queues it if Fluxer has that route paused.
// Returns 'done', 'queued' or 'locked' (refused for permissions; see above).
// Other failures throw as before.
export async function changeRole(client, guildId, userId, roleId, add) {
  const change = { guildId, userId, roleId, add, at: Date.now() };
  const lock = lockQ.get.get(guildId, roleId);
  if (lock) {
    if (Date.now() - lock.checked_at < RECHECK_MS) return 'locked';
    lockQ.touch.run(Date.now(), guildId, roleId); // this attempt is the re-check
  }
  try {
    await (add ? client.rest.put(rolePath(change)) : client.rest.delete(rolePath(change)));
    pending.delete(`${guildId}:${userId}:${roleId}`);
    if (lock) unlockRole(guildId, roleId);
    return 'done';
  } catch (err) {
    if (isPermissionError(err)) {
      pending.delete(`${guildId}:${userId}:${roleId}`);
      await lockRole(client, guildId, roleId, err);
      return 'locked';
    }
    if (err?.name !== 'FluxerPausedError') throw err;
    pending.set(`${guildId}:${userId}:${roleId}`, change);
    logger.info(`[RR] Fluxer has role changes paused, ${add ? 'adding' : 'removing'} role ${roleId} for ${userId} in ${guildId} once it lifts (${pending.size} waiting).`);
    start(client);
    return 'queued';
  }
}

function start(client) {
  if (timer) return;
  timer = setInterval(() => flush(client).catch(() => {}), FLUSH_EVERY_MS);
  timer.unref?.();
}

async function flush(client) {
  for (const [key, c] of pending) {
    if (Date.now() - c.at > MAX_AGE_MS) { pending.delete(key); continue; }
    const route = routeKey(c.add ? 'PUT' : 'DELETE', rolePath(c));
    if (pauseRemainingMs(route) > 0) continue;
    try {
      await (c.add ? client.rest.put(rolePath(c)) : client.rest.delete(rolePath(c)));
      pending.delete(key);
    } catch (err) {
      if (err?.statusCode === 429) break; // paused again: wait for the next flush
      pending.delete(key);
      if (isPermissionError(err)) { await lockRole(client, c.guildId, c.roleId, err); continue; }
      logger.warn(`[RR] Queued role ${c.add ? 'add' : 'removal'} for ${c.userId} in ${c.guildId} failed:`, err.message);
    }
  }
  if (!pending.size) { clearInterval(timer); timer = null; }
}
