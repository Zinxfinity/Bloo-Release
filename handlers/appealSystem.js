// ============================================================
//  handlers/appealSystem.js
//
//  Per-guild ban appeal system. Banned users DM the bot with:
//    appeal <guildId> <reason>
//  Staff approve/deny via !appeal command.
//
//  Tables:
//    appeal_config , per-guild settings
//    ban_appeals   , individual appeal records
// ============================================================

import db from '../db.js';
import { isGuildBlocked } from './guildBlacklist.js';
import { isNotBannedError } from '../utils/notBanned.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS appeal_config (
    guild_id      TEXT    PRIMARY KEY,
    enabled       INTEGER NOT NULL DEFAULT 0,
    channel_id    TEXT,
    cooldown_days INTEGER NOT NULL DEFAULT 7
  );

  CREATE TABLE IF NOT EXISTS ban_appeals (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    username     TEXT    NOT NULL,
    reason       TEXT    NOT NULL,
    status       TEXT    NOT NULL DEFAULT 'pending',
    resolved_by  TEXT,
    resolve_reason TEXT,
    message_id   TEXT,
    submitted_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
    resolved_at  INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_ban_appeals_guild  ON ban_appeals (guild_id, status);
  CREATE INDEX IF NOT EXISTS idx_ban_appeals_user   ON ban_appeals (guild_id, user_id);
`);

// ─── getAppealConfig ──────────────────────────────────────────
export function getAppealConfig(guildId) {
  const row = db.prepare('SELECT * FROM appeal_config WHERE guild_id = ?').get(guildId);
  return row ?? { guild_id: guildId, enabled: 0, channel_id: null, cooldown_days: 7 };
}

// ─── setAppealConfig ──────────────────────────────────────────
export function setAppealConfig(guildId, fields = {}) {
  db.prepare(`
    INSERT INTO appeal_config (guild_id, enabled, channel_id, cooldown_days)
    VALUES (?, 0, NULL, 7)
    ON CONFLICT(guild_id) DO NOTHING
  `).run(guildId);

  const VALID = ['enabled', 'channel_id', 'cooldown_days'];
  for (const [k, v] of Object.entries(fields)) {
    if (!VALID.includes(k)) continue;
    db.prepare(`UPDATE appeal_config SET ${k} = ? WHERE guild_id = ?`).run(v, guildId);
  }
}

// ─── getLastAppeal ────────────────────────────────────────────
// Returns the most recent appeal by this user for this guild.
export function getLastAppeal(guildId, userId) {
  return db.prepare(`
    SELECT * FROM ban_appeals
    WHERE guild_id = ? AND user_id = ?
    ORDER BY submitted_at DESC LIMIT 1
  `).get(guildId, userId) ?? null;
}

// ─── createAppeal ─────────────────────────────────────────────
// Returns the new appeal ID.
export function createAppeal({ guildId, userId, username, reason }) {
  const result = db.prepare(`
    INSERT INTO ban_appeals (guild_id, user_id, username, reason, status, submitted_at)
    VALUES (?, ?, ?, ?, 'pending', ?)
  `).run(guildId, userId, username, reason, Date.now());
  return result.lastInsertRowid;
}

// ─── setAppealMessageId ───────────────────────────────────────
export function setAppealMessageId(appealId, messageId) {
  db.prepare('UPDATE ban_appeals SET message_id = ? WHERE id = ?').run(messageId, appealId);
}

// ─── getAppeal ────────────────────────────────────────────────
export function getAppeal(appealId) {
  return db.prepare('SELECT * FROM ban_appeals WHERE id = ?').get(appealId) ?? null;
}

// ─── getPendingAppeals ────────────────────────────────────────
export function getPendingAppeals(guildId) {
  return db.prepare(`
    SELECT * FROM ban_appeals
    WHERE guild_id = ? AND status = 'pending'
    ORDER BY submitted_at ASC
  `).all(guildId);
}

// ─── resolveAppeal ────────────────────────────────────────────
export function resolveAppeal(appealId, resolvedBy, status, reason) {
  db.prepare(`
    UPDATE ban_appeals
    SET status = ?, resolved_by = ?, resolve_reason = ?, resolved_at = ?
    WHERE id = ?
  `).run(status, resolvedBy, reason, Date.now(), appealId);
}

// ─── Which servers is this person banned from? ──────────────────
// Lets a banned member appeal by picking a server instead of pasting its ID.
// Nothing is stored: each lookup asks Fluxer, live, whether the person is
// banned in each server that takes appeals through Bloo (the only servers
// an appeal can go to anyway). That covers bans made in Fluxer itself,
// before Bloo joined, and unbans as soon as they happen.
//
// One ban check per appeal server, paced by utils/fluxerGuard.js, so a
// person's result is cached for 10 minutes and a second request while one
// is running shares it. MAX_SERVERS_CHECKED caps the work if appeals ever
// get popular; past it, the server ID route still works.

const LOOKUP_TTL_MS       = 10 * 60_000;
const MAX_SERVERS_CHECKED = 60;
const _banLookups = new Map(); // userId -> { at, promise }

const _appealServers = db.prepare(`
  SELECT guild_id FROM appeal_config
  WHERE enabled = 1 AND channel_id IS NOT NULL AND channel_id != ''
  ORDER BY guild_id
`);
let _nameStmt = null;

// The server's name as Bloo last saw it (guild_presence), or null.
export function storedGuildName(guildId) {
  try {
    _nameStmt ??= db.prepare('SELECT name FROM guild_presence WHERE guild_id = ?');
    return _nameStmt.get(guildId)?.name ?? null;
  } catch { return null; }
}

// getBan(guildId) resolves the ban object, or null when not banned.
// nameOf(guildId) is optional and wins over the stored name.
// Resolves [{ guildId, name }], sorted by name.
export function findAppealableBans(userId, getBan, { nameOf = null, fresh = false } = {}) {
  const hit = _banLookups.get(userId);
  if (!fresh && hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.promise;

  const promise = (async () => {
    const ids = _appealServers.all().map(r => r.guild_id)
      .filter(id => !isGuildBlocked(id))
      .slice(0, MAX_SERVERS_CHECKED);
    const found = [];
    let failed = 0;
    for (const guildId of ids) {
      // 404 means not banned there. Anything else (rate limit, Fluxer down,
      // Bloo lost Ban Members) means we don't know, which isn't "no ban".
      const ban = await Promise.resolve().then(() => getBan(guildId)).catch(err => {
        if (!isNotBannedError(err)) failed++;
        return null;
      });
      if (!ban) continue;
      const name = (nameOf && nameOf(guildId)) || storedGuildName(guildId) || `Server ${guildId}`;
      found.push({ guildId, name });
    }
    // Nothing found but some checks failed: say "try again", not "no bans"
    // (rejecting also keeps the half-done result out of the cache).
    if (!found.length && failed) throw new Error(`${failed} ban check(s) failed`);
    return found.sort((a, b) => a.name.localeCompare(b.name));
  })();

  _banLookups.set(userId, { at: Date.now(), promise });
  promise.catch(() => _banLookups.delete(userId));
  return promise;
}

// After an appeal is sent, the next lookup should start fresh.
export function forgetBanLookup(userId) {
  _banLookups.delete(userId);
}
