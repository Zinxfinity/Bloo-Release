// ============================================================
//  handlers/serverNotices.js
//
//  Telling one server about something: a setting that's broken, or a fix or
//  update the Bloo team wants them to know about. A notice shows on that
//  server's dashboard (the Service Status page and banner, from the same
//  notifications table dashboard/routes/notifications.js uses), goes to its
//  notification webhook if it has one, and is DMed to the owner.
//
//  A notice with a `key` exists once. Hitting the same problem again sends
//  nothing new, so a broken setting can't DM the owner for every ticket.
//  clearServerNotice() takes it down once the problem is gone.
// ============================================================

import crypto from 'node:crypto';
import db from '../db.js';
import logger from '../utils/logger.js';
import { knownOwnerOf, isGuildBlocked } from './guildBlacklist.js';

// The bot can start before the dashboard, which also creates these.
db.exec(`
  CREATE TABLE IF NOT EXISTS notifications (
    id           TEXT    PRIMARY KEY,
    guild_id     TEXT,
    type         TEXT    NOT NULL DEFAULT 'announcement',
    title        TEXT    NOT NULL,
    body         TEXT    NOT NULL,
    scope        TEXT    NOT NULL DEFAULT 'guild',
    posted_by    TEXT,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER,
    is_critical  INTEGER NOT NULL DEFAULT 0,
    archived     INTEGER NOT NULL DEFAULT 0,
    archived_by  TEXT,
    archived_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS notification_webhooks (
    guild_id    TEXT PRIMARY KEY,
    webhook_url TEXT NOT NULL,
    added_by    TEXT,
    added_at    INTEGER NOT NULL
  );
`);
for (const column of ['notice_key TEXT', 'emoji TEXT', 'expires_at INTEGER', 'is_critical INTEGER NOT NULL DEFAULT 0', 'archived INTEGER NOT NULL DEFAULT 0', 'archived_by TEXT', 'archived_at INTEGER']) {
  try { db.exec(`ALTER TABLE notifications ADD COLUMN ${column}`); } catch { /* already there */ }
}

// The types the dashboard knows how to show. Staying off its critical ones
// keeps a fixable setting from raising a red alert for every staff member.
export const NOTICE_TYPES = ['update', 'announcement', 'info', 'warning', 'maintenance', 'security'];
const CRITICAL = new Set(['warning', 'maintenance', 'security']);
const NOTICE_COLOR = { update: 0x60a5fa, announcement: 0x4ade80, info: 0x818cf8, warning: 0xf87171, maintenance: 0xfbbf24, security: 0xe879f9 };

const q = {
  activeByKey: db.prepare(`SELECT id FROM notifications WHERE guild_id = ? AND notice_key = ? AND archived = 0 LIMIT 1`),
  insert: db.prepare(`
    INSERT INTO notifications (id, guild_id, type, title, body, scope, posted_by, created_at, is_critical, notice_key)
    VALUES (?, ?, ?, ?, ?, 'guild', ?, ?, ?, ?)
  `),
  archiveKey: db.prepare(`UPDATE notifications SET archived = 1, archived_by = 'system', archived_at = ? WHERE guild_id = ? AND notice_key = ? AND archived = 0`),
  archiveId: db.prepare(`UPDATE notifications SET archived = 1, archived_by = ?, archived_at = ? WHERE guild_id = ? AND id = ? AND archived = 0`),
  list: db.prepare(`SELECT id, type, title, created_at, notice_key FROM notifications WHERE guild_id = ? AND archived = 0 ORDER BY created_at DESC LIMIT 20`),
  webhook: db.prepare(`SELECT webhook_url FROM notification_webhooks WHERE guild_id = ?`),
};

export const listServerNotices = guildId => q.list.all(guildId);
export const hasActiveNotice = (guildId, key) => !!q.activeByKey.get(guildId, key);

export function clearServerNotice(guildId, key) {
  return q.archiveKey.run(Date.now(), guildId, key).changes > 0;
}
export function clearServerNoticeById(guildId, id, by) {
  return q.archiveId.run(by, Date.now(), guildId, id).changes > 0;
}

// Closed DMs are normal, so this reports rather than throws.
export async function dmOwner(client, guildId, embed) {
  const ownerId = client.guilds?.get?.(guildId)?.ownerId ?? knownOwnerOf(guildId);
  if (!ownerId) return false;
  try {
    const dm = await client.rest.post('/users/@me/channels', { body: { recipient_id: ownerId } });
    if (!dm?.id) return false;
    await client.rest.post(`/channels/${dm.id}/messages`, { body: { embeds: [embed], allowed_mentions: { parse: [] } } });
    return true;
  } catch { return false; }
}

async function postWebhook(guildId, embed) {
  const url = q.webhook.get(guildId)?.webhook_url;
  if (!url) return false;
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Bloo', embeds: [embed], allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    });
    return r.ok;
  } catch { return false; }
}

// Returns { created, dm, webhook }. created is false if this key is already up,
// or the server is blacklisted, and then nothing was sent.
export async function sendServerNotice(client, { guildId, key = null, type = 'update', title, body, by = 'system' }) {
  if (isGuildBlocked(guildId)) return { created: false, dm: false, webhook: false };
  if (key && q.activeByKey.get(guildId, key)) return { created: false, dm: false, webhook: false };

  q.insert.run(crypto.randomBytes(8).toString('hex'), guildId, type, title, body, by, Date.now(), CRITICAL.has(type) ? 1 : 0, key);

  const serverName = client.guilds?.get?.(guildId)?.name;
  const embed = {
    color: NOTICE_COLOR[type] ?? 0x60a5fa,
    title,
    description: body,
    footer: { text: serverName ? `About your server: ${serverName}` : `About your server: ${guildId}` },
    timestamp: new Date().toISOString(),
  };
  const [dm, webhook] = await Promise.all([dmOwner(client, guildId, embed), postWebhook(guildId, embed)]);
  logger.info(`[NOTICE] "${title}" for ${guildId}: owner DM ${dm ? 'sent' : 'not delivered'}${webhook ? ', webhook sent' : ''}`);
  return { created: true, dm, webhook };
}
