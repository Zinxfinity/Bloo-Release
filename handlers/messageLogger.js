import db from '../db.js';
import { messageLink } from '../config/instance.js';
import { postLog } from './logging/send.js';
import { kindOn, includeBots } from './logging/settings.js';
import { findAudit, AUDIT } from './logging/audit.js';

// ─── Schema ───────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS message_log_config (
    guild_id    TEXT PRIMARY KEY,
    channel_id  TEXT,
    enabled     INTEGER NOT NULL DEFAULT 0,
    log_edits   INTEGER NOT NULL DEFAULT 0,
    log_deletes INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS message_log_ignored (
    guild_id   TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, channel_id)
  );
`);

for (const col of [
  `ALTER TABLE message_log_config ADD COLUMN log_sent    INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE message_log_config ADD COLUMN log_bot     INTEGER NOT NULL DEFAULT 0`,
  // 'detailed' (default), 'minimal' or 'embed'; drawn by handlers/logging/render.js.
  `ALTER TABLE message_log_config ADD COLUMN log_style   TEXT NOT NULL DEFAULT 'detailed'`,
]) { try { db.exec(col); } catch { /* already exists */ } }

// 'embed' added 2026-11-24 (Aplyet's request): a card like Fluxy's logs.
export const LOG_STYLES = ['detailed', 'minimal', 'embed'];

const stmts = {
  get:    db.prepare(`SELECT * FROM message_log_config WHERE guild_id = ?`),
  ensure: db.prepare(`INSERT OR IGNORE INTO message_log_config (guild_id) VALUES (?)`),
  set:    db.prepare(`
    UPDATE message_log_config SET channel_id=?, enabled=?, updated_at=unixepoch()
    WHERE guild_id = ?
  `),
  isIgnored: db.prepare(`
    SELECT 1 FROM message_log_ignored WHERE guild_id = ? AND channel_id = ?
  `),
};

function getConfig(guildId) {
  stmts.ensure.run(guildId);
  return stmts.get.get(guildId);
}

function isIgnored(guildId, channelId) {
  return !!stmts.isIgnored.get(guildId, channelId);
}

export async function resolveAuthor(client, guildId, userId) {
  // Uncached PartialMessage entries (e.g. from a bulk delete) carry no
  // author at all, guard here rather than fetching /members/undefined and
  // ultimately returning the literal string "undefined" once interpolated.
  if (!userId) return 'Unknown user';
  try {
    const member = await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
    if (member) {
      return member.nick ?? member.user?.global_name ?? member.user?.username ?? userId;
    }
  } catch { /* best effort */ }
  return userId;
}

// ─── Who did it ───────────────────────────────────────────────────────────────
// Every log entry names the person as username#0000 (id): the ID survives
// renames, so staff can still find, ban or kick someone who deleted their
// messages and changed their name. `known` is user data already in hand (from
// the event), which saves a lookup and keeps the name they had at the time.
export const userTag = u => u?.username
  ? (u.discriminator && u.discriminator !== '0' ? `${u.username}#${u.discriminator}` : u.username)
  : null;

export async function describeUser(client, guildId, userId, known = null) {
  if (!userId) return { id: null, tag: 'Unknown user' };
  let user = known?.username ? known : null;
  if (!user) {
    const member = await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
    user = member?.user ?? await client.rest.get(`/users/${userId}`).catch(() => null);
  }
  return { id: userId, tag: userTag(user) ?? 'Unknown user' };
}

export function setMsgLogStyle(guildId, style) {
  if (!LOG_STYLES.includes(style)) throw new Error(`Log style must be one of: ${LOG_STYLES.join(', ')}.`);
  stmts.ensure.run(guildId);
  db.prepare(`UPDATE message_log_config SET log_style = ?, updated_at = unixepoch() WHERE guild_id = ?`).run(style, guildId);
}

export function setMessageLogConfig(guildId, channelId, enabled) {
  stmts.ensure.run(guildId);
  stmts.set.run(channelId, enabled ? 1 : 0, guildId);
}

export function getMessageLogConfig(guildId) {
  return getConfig(guildId);
}

// ─── Message logs (posted through handlers/logging) ──────────────────────────
// Since 2026-11-24 every log goes through handlers/logging/send.js, which
// picks the channel (or forum post) and draws the server's style, including
// the new embed. Aplyet's requests for these entries:
//   - the nickname they had at the time, beside their name,
//   - a link to the message (edits) and its ID, instead of the user ID in
//     brackets (the mention already carries it; the ID is in the small print),
//   - when a deleted message was sent as well as when it was deleted, and
//     who deleted it when it was a moderator (Fluxer's audit log only
//     records deleting someone else's message, never your own).

// Server nickname from the event or the gateway cache; no request to Fluxer.
export function memberNick(client, guildId, userId, message = null) {
  const fromEvent = message?.member?.nick ?? message?.member?.nickname;
  if (fromEvent) return fromEvent;
  try {
    const m = client.guilds?.get?.(guildId)?.members?.get?.(userId) ?? client.guilds?.cache?.get?.(guildId)?.members?.cache?.get?.(userId);
    return m?.nick ?? m?.nickname ?? null;
  } catch { return null; }
}

// When a message was sent, from its ID (a snowflake holds its creation time).
export const sentAt = id => { try { return Math.floor((Number(BigInt(id) >> 22n) + 1420070400000) / 1000); } catch { return null; } };

const attachmentNames = m => {
  const list = m?.attachments;
  const arr = list ? (typeof list.values === 'function' ? [...list.values()] : Array.isArray(list) ? list : []) : [];
  return arr.map(a => a?.filename ?? a?.name).filter(Boolean);
};

export async function logMessageSent(client, message) {
  const guildId   = message.guildId;
  const channelId = message.channelId;
  if (!guildId || !channelId) return;
  if (!kindOn(guildId, 'sent')) return;
  if (!includeBots(guildId) && message.author?.bot) return;

  const userId = message.author?.id ?? message.authorId;
  const u = await describeUser(client, guildId, userId, message.author);
  const files = attachmentNames(message);
  await postLog(client, guildId, 'sent', {
    icon: '📨', title: 'Message sent', color: 'neutral', channelId, userLabel: 'Author',
    user: { ...u, nick: memberNick(client, guildId, userId, message) },
    body: { name: 'Content', value: message.content || '*(no text content)*' },
    fields: files.length ? [{ name: 'Attachments', value: files.join(', ') }] : [],
    link: messageLink(guildId, channelId, message.id),
    ids: [['Message ID', message.id], ['User ID', userId]],
    minimal: `sent: ${String(message.content ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
  }, { where: channelId });
}

export async function logMessageDelete(client, message, guildIdOverride) {
  // MESSAGE_DELETE payloads carry no top-level guildId, only via the cached channel.
  // guildIdOverride lets the event handler pass its own already-resolved value
  // (which may include a channel-fetch fallback the event handler performed)
  // instead of this function silently failing if message.channel isn't hydrated.
  const guildId   = guildIdOverride ?? message.guildId ?? message.channel?.guildId ?? null;
  const channelId = message.channelId;
  if (!guildId || !channelId) return;
  if (!kindOn(guildId, 'deleted')) return;
  if (!includeBots(guildId) && message.author?.bot) return;
  if (isIgnored(guildId, channelId)) return;

  const userId = message.authorId ?? message.author?.id;
  const u = await describeUser(client, guildId, userId, message.author);
  // A moderator deleting someone else's message leaves an audit entry naming
  // the author and the channel; it may arrive just after this event.
  const audit = userId ? await findAudit(guildId, AUDIT.MessageDelete,
    e => e.targetId === userId && (!e.options?.channel_id || e.options.channel_id === channelId)) : null;
  const by = audit?.userId && audit.userId !== userId ? await describeUser(client, guildId, audit.userId) : null;
  const sent = sentAt(message.id);
  const files = attachmentNames(message);
  const now = Math.floor(Date.now() / 1000);
  await postLog(client, guildId, 'deleted', {
    icon: '🗑️', title: 'Message deleted', color: 'delete', channelId, userLabel: 'Author',
    user: { ...u, nick: memberNick(client, guildId, userId, message) },
    body: { name: 'Content', value: message.content || (message.partial ? '*(Bloo hadn\'t seen this message, so its content is unknown)*' : '*(no text content)*') },
    fields: [
      ...(sent ? [{ name: 'Sent', value: `<t:${sent}:F> (<t:${sent}:R>)`, inline: true }] : []),
      { name: 'Deleted', value: `<t:${now}:F>`, inline: true },
      ...(files.length ? [{ name: 'Attachments', value: files.join(', ') }] : []),
    ],
    by, reason: audit?.reason ?? null,
    ids: [['Message ID', message.id], ...(userId ? [['User ID', userId]] : [])],
    minimal: `deleted: ${String(message.content ?? '').replace(/\s+/g, ' ').slice(0, 300)}`,
  }, { where: channelId });
}

// A purge: one entry for the lot, not one per message.
export async function logBulkDelete(client, guildId, channelId, ids, messages = []) {
  if (!guildId || !channelId || !ids?.length) return;
  if (!kindOn(guildId, 'deleted')) return;
  if (isIgnored(guildId, channelId)) return;
  const audit = await findAudit(guildId, AUDIT.MessageBulkDelete, e => !e.targetId || e.targetId === channelId);
  const by = audit?.userId ? await describeUser(client, guildId, audit.userId) : null;
  const seen = messages.filter(m => m?.content);
  const lines = seen.slice(0, 25).map(m => `${m.author?.username ?? 'Someone'}: ${String(m.content).replace(/\s+/g, ' ').slice(0, 120)}`);
  if (seen.length > 25) lines.push(`…and ${seen.length - 25} more Bloo had seen`);
  await postLog(client, guildId, 'deleted', {
    icon: '🧹', title: `${ids.length} messages deleted at once`, color: 'delete', channelId,
    description: seen.length ? null : 'Bloo hadn\'t seen any of them, so their content is unknown.',
    ...(lines.length ? { body: { name: `Content Bloo had seen (${seen.length} of ${ids.length})`, value: lines.join('\n') } } : {}),
    by, reason: audit?.reason ?? null,
    ids: [['Channel ID', channelId]],
    minimal: `${ids.length} messages deleted at once`,
  }, { where: channelId });
}

export async function logMessageEdit(client, oldMessage, newMessage, guildIdOverride) {
  const guildId   = guildIdOverride ?? newMessage.guildId;
  const channelId = newMessage.channelId;
  if (!guildId || !channelId) return;
  if (!kindOn(guildId, 'edited')) return;
  if (!includeBots(guildId) && newMessage.author?.bot) return;
  if (isIgnored(guildId, channelId)) return;

  const userId = newMessage.author?.id ?? newMessage.authorId;
  const before = oldMessage?.content ?? '*(Bloo hadn\'t seen the earlier version)*';
  const after  = newMessage.content || '*(empty)*';
  if (before === after) return;
  const u = await describeUser(client, guildId, userId, newMessage.author);
  await postLog(client, guildId, 'edited', {
    icon: '✏️', title: 'Message edited', color: 'update', channelId, userLabel: 'Author',
    user: { ...u, nick: memberNick(client, guildId, userId, newMessage) },
    before, after,
    link: messageLink(guildId, channelId, newMessage.id),
    ids: [['Message ID', newMessage.id], ['User ID', userId]],
    minimal: `edited: ${String(before).replace(/\s+/g, ' ').slice(0, 150)} → ${String(after).replace(/\s+/g, ' ').slice(0, 150)}`,
  }, { where: channelId });
}

// ─── Aliases for modlog.js command ────────────────────────────────────────────
export function getMsgLogConfig(guildId) {
  return getMessageLogConfig(guildId);
}

export function setMsgLogChannel(guildId, channelId) {
  // Always enable when a channel is set, always disable when cleared
  setMessageLogConfig(guildId, channelId, channelId ? 1 : 0);
}

export function setMsgLogToggle(guildId, type, enabled) {
  const COLUMN_MAP = {
    sent:    'log_sent',
    edited:  'log_edits',
    deleted: 'log_deletes',
    bot:     'log_bot',
  };
  const col = COLUMN_MAP[type];
  if (!col) return;
  stmts.ensure.run(guildId);
  db.prepare(`UPDATE message_log_config SET ${col} = ? WHERE guild_id = ?`).run(enabled ? 1 : 0, guildId);
}

export function addIgnoredChannel(guildId, channelId) {
  try {
    db.prepare('INSERT OR IGNORE INTO message_log_ignored (guild_id, channel_id) VALUES (?, ?)').run(guildId, channelId);
  } catch {}
}

export function removeIgnoredChannel(guildId, channelId) {
  try {
    db.prepare('DELETE FROM message_log_ignored WHERE guild_id = ? AND channel_id = ?').run(guildId, channelId);
  } catch {}
}

export function getIgnoredChannels(guildId) {
  try {
    return db.prepare('SELECT channel_id FROM message_log_ignored WHERE guild_id = ? ORDER BY channel_id').all(guildId).map(r => r.channel_id);
  } catch { return []; }
}
