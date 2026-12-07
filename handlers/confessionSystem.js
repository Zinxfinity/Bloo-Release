// ============================================================
//  handlers/confessionSystem.js
//
//  Per-guild anonymous confession system.
//  Members DM the bot: confess <guildId> <text>
//  Staff configure via !confess command.
//
//  Tables:
//    confession_config    , per-guild settings
//    confessions          , individual confession records
//    confession_blacklist , blocked users per guild
// ============================================================

import db from '../db.js';
import { hasFilteredWord } from './wordFilter.js';
import { isGuildBlocked } from './guildBlacklist.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS confession_config (
    guild_id      TEXT    PRIMARY KEY,
    enabled       INTEGER NOT NULL DEFAULT 0,
    channel_id    TEXT,
    mod_channel_id TEXT,
    moderation    INTEGER NOT NULL DEFAULT 0,
    allow_replies INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS confessions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id     TEXT    NOT NULL,
    author_id    TEXT    NOT NULL,
    content      TEXT    NOT NULL,
    reply_to     INTEGER,
    status       TEXT    NOT NULL DEFAULT 'pending',
    message_id   TEXT,
    submitted_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );

  CREATE TABLE IF NOT EXISTS confession_blacklist (
    guild_id TEXT NOT NULL,
    user_id  TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  );

  CREATE INDEX IF NOT EXISTS idx_confessions_guild  ON confessions (guild_id, status);
`);

// Forum confessions: the tag put on each post (optional), and the post a
// confession became, so its anonymous replies can go inside it.
for (const col of ['ALTER TABLE confession_config ADD COLUMN forum_tag_id TEXT', 'ALTER TABLE confessions ADD COLUMN thread_id TEXT']) {
  try { db.exec(col); } catch { /* already there */ }
}

// Whether members can also type b!confess in the server (commands/fun/confess.js).
try { db.exec('ALTER TABLE confession_config ADD COLUMN allow_in_server INTEGER NOT NULL DEFAULT 1'); } catch { /* already added */ }
// show_author: reviewers can see who sent a confession before approving it.
// author_visible records that per confession, so turning it on later can't
// unmask anything that was sent while it was off.
try { db.exec('ALTER TABLE confession_config ADD COLUMN show_author INTEGER NOT NULL DEFAULT 0'); } catch { /* already added */ }
try { db.exec('ALTER TABLE confessions ADD COLUMN author_visible INTEGER NOT NULL DEFAULT 0'); } catch { /* already added */ }

// ─── getConfessionConfig ──────────────────────────────────────
export function getConfessionConfig(guildId) {
  return db.prepare('SELECT * FROM confession_config WHERE guild_id = ?').get(guildId)
    ?? { guild_id: guildId, enabled: 0, channel_id: null, mod_channel_id: null, moderation: 0, allow_replies: 1, allow_in_server: 1, show_author: 0, forum_tag_id: null };
}

// ─── setConfessionConfig ──────────────────────────────────────
export function setConfessionConfig(guildId, fields = {}) {
  db.prepare(`
    INSERT INTO confession_config (guild_id) VALUES (?)
    ON CONFLICT(guild_id) DO NOTHING
  `).run(guildId);

  const VALID = ['enabled', 'channel_id', 'mod_channel_id', 'moderation', 'allow_replies', 'allow_in_server', 'show_author', 'forum_tag_id'];
  for (const [k, v] of Object.entries(fields)) {
    if (!VALID.includes(k)) continue;
    db.prepare(`UPDATE confession_config SET ${k} = ? WHERE guild_id = ?`).run(v, guildId);
  }
}

// ─── isBlacklisted ────────────────────────────────────────────
export function isBlacklisted(guildId, userId) {
  return !!db.prepare('SELECT 1 FROM confession_blacklist WHERE guild_id = ? AND user_id = ?').get(guildId, userId);
}

// ─── blacklistConfessionUser ──────────────────────────────────
export function blacklistConfessionUser(guildId, userId) {
  db.prepare('INSERT OR IGNORE INTO confession_blacklist (guild_id, user_id) VALUES (?, ?)').run(guildId, userId);
}

// ─── unblacklistConfessionUser ────────────────────────────────
export function unblacklistConfessionUser(guildId, userId) {
  db.prepare('DELETE FROM confession_blacklist WHERE guild_id = ? AND user_id = ?').run(guildId, userId);
}

// ─── createConfession ─────────────────────────────────────────
// Returns new confession ID.
export function createConfession({ guildId, authorId, content, replyTo = null, authorVisible = false }) {
  const result = db.prepare(`
    INSERT INTO confessions (guild_id, author_id, content, reply_to, status, submitted_at, author_visible)
    VALUES (?, ?, ?, ?, 'pending', ?, ?)
  `).run(guildId, authorId, content, replyTo ?? null, Date.now(), authorVisible ? 1 : 0);
  return result.lastInsertRowid;
}

// ─── getConfession ────────────────────────────────────────────
export function getConfession(confessionId) {
  return db.prepare('SELECT * FROM confessions WHERE id = ?').get(confessionId) ?? null;
}

// ─── getPendingConfessions ────────────────────────────────────
export function getPendingConfessions(guildId) {
  return db.prepare(`
    SELECT * FROM confessions
    WHERE guild_id = ? AND status = 'pending'
    ORDER BY submitted_at ASC
  `).all(guildId);
}

// ─── setConfessionStatus ──────────────────────────────────────
// threadId: the forum post the confession became (forum channels only).
export function setConfessionStatus(confessionId, status, messageId = null, threadId = null) {
  db.prepare(`
    UPDATE confessions SET status = ?, message_id = ?, thread_id = ? WHERE id = ?
  `).run(status, messageId, threadId, confessionId);
}

// ─── revealConfessionAuthor ───────────────────────────────────
// Returns the author_id for audit, never called publicly, only Server Owner.
// Numbers are shared across servers, so it has to be this server's confession.
export function revealConfessionAuthor(guildId, confessionId) {
  return db.prepare('SELECT author_id FROM confessions WHERE id = ? AND guild_id = ?').get(confessionId, guildId)?.author_id ?? null;
}

// ─── Shared with b!confess and the dashboard ──────────────────
export class ConfessionError extends Error {}
export const CONFESSION_COLOR = 0xa78bfa; // purple

// The public embed for a confession or an anonymous reply.
export function confessionEmbed(id, content, replyTo = null, authorSeen = false) {
  return {
    title: replyTo ? `💜  Anonymous Reply to Confession #${replyTo}` : `💜  Anonymous Confession #${id}`,
    description: content,
    color: CONFESSION_COLOR,
    footer: { text: authorSeen ? `Confession #${id} • Anonymous to members, reviewers could see who sent it` : `Confession #${id} • Submitted anonymously` },
    timestamp: new Date().toISOString(),
  };
}

function pendingIn(guildId, confessionId) {
  const c = getConfession(confessionId);
  if (!c || c.guild_id !== guildId || c.status !== 'pending') throw new ConfessionError('No pending confession with that ID.');
  return c;
}

// ─── Where confessions go ─────────────────────────────────────────────────────
// Text (0) and announcement (5) channels take a message per confession.
// Forum (15) and media (16) channels take a post per confession, titled
// "Confession #12", and its anonymous replies go inside that post. Requested
// by gatomutualista#3860.
export const CONFESSION_CHANNEL_TYPES = new Set([0, 5, 15, 16]);
export const REVIEW_CHANNEL_TYPES = new Set([0, 5]);
const FORUM_TYPES = new Set([15, 16]);

const typeCache = new Map(); // channelId -> { channel, at }
async function channelInfo(client, channelId, fresh = false) {
  const hit = typeCache.get(channelId);
  if (!fresh && hit && Date.now() - hit.at < 10 * 60_000) return hit.channel;
  const channel = await client.rest.get(`/channels/${channelId}`).catch(() => null);
  if (channel) {
    typeCache.set(channelId, { channel, at: Date.now() });
    if (typeCache.size > 1000) typeCache.delete(typeCache.keys().next().value);
  }
  return channel ?? hit?.channel ?? null;
}

// The confession channel's forum tags, for b!confess tag and the dashboard.
// isForum is false for a text channel (it has no tags).
export async function confessionForumInfo(client, guildId) {
  const cfg = getConfessionConfig(guildId);
  if (!cfg.channel_id) return { isForum: false, tags: [], tagId: null };
  const ch = await channelInfo(client, cfg.channel_id, true);
  const tags = Array.isArray(ch?.available_tags) ? ch.available_tags.map(t => ({ id: String(t.id), name: String(t.name ?? '') })) : [];
  return { isForum: FORUM_TYPES.has(ch?.type), tags, tagId: tags.some(t => t.id === cfg.forum_tag_id) ? cfg.forum_tag_id : null };
}

// Posts one confession or reply where the server wants it. Returns
// { messageId, threadId } or null if Fluxer refused. Nothing in a confession
// can ping anyone: the text is the member's, and staff didn't write it.
async function postConfession(client, guildId, c) {
  const cfg = getConfessionConfig(guildId);
  if (!cfg.channel_id) return null;
  const embed = confessionEmbed(c.id, c.content, c.reply_to, !!c.author_visible);
  const message = { embeds: [embed], allowed_mentions: { parse: [] } };
  const ch = await channelInfo(client, cfg.channel_id);
  if (!FORUM_TYPES.has(ch?.type)) {
    const msg = await client.rest.post(`/channels/${cfg.channel_id}/messages`, { body: message }).catch(() => null);
    return msg?.id ? { messageId: msg.id, threadId: null } : null;
  }
  // A reply goes inside its confession's post, if that post is still there.
  if (c.reply_to) {
    const original = getConfession(c.reply_to);
    if (original?.thread_id) {
      const msg = await client.rest.post(`/channels/${original.thread_id}/messages`, { body: message }).catch(() => null);
      if (msg?.id) return { messageId: msg.id, threadId: original.thread_id };
    }
  }
  const tags = Array.isArray(ch.available_tags) ? ch.available_tags.map(t => String(t.id)) : [];
  const tag = cfg.forum_tag_id && tags.includes(String(cfg.forum_tag_id)) ? [String(cfg.forum_tag_id)] : [];
  const name = c.reply_to ? `Reply to Confession #${c.reply_to}` : `Confession #${c.id}`;
  const post = await client.rest.post(`/channels/${cfg.channel_id}/threads`, {
    body: { name, type: 11, message, ...(tag.length ? { applied_tags: tag } : {}) },
  }).catch(() => null);
  if (!post?.id) return null;
  return { messageId: post.message?.id ?? post.last_message_id ?? post.id, threadId: post.id };
}

const SUBMIT_COOLDOWN_MS = 30_000;
const lastSubmit = new Map();

// A DM confession names a server by ID, so anyone could aim one at a server
// they aren't in, or one that banned them. Fluxer answers 404 for a
// non-member. Any other failure refuses too, since posting unchecked would
// let the gap back in.
async function checkMember(client, guildId, userId) {
  try {
    await client.rest.get(`/guilds/${guildId}/members/${userId}`);
  } catch (err) {
    if (err?.status === 404 || err?.statusCode === 404) throw new ConfessionError('You need to be a member of that server to confess there.');
    throw new ConfessionError('Bloo couldn\'t check that you\'re in that server. Please try again in a minute.');
  }
}

// When reviewers can see authors, a member's first confession there is held
// back once with a warning, and goes through if they send it again within
// the hour. Anyone with an earlier confession sent that way was already
// told, so nothing new is stored. The hour is kept in memory only.
const WARN_WINDOW_MS = 60 * 60_000;
const warnedAt = new Map();
function needsAuthorWarning(guildId, authorId) {
  const key = `${guildId}:${authorId}`;
  for (const [k, at] of warnedAt) if (Date.now() - at > WARN_WINDOW_MS) warnedAt.delete(k);
  if (warnedAt.has(key)) return false;
  if (db.prepare('SELECT 1 FROM confessions WHERE guild_id = ? AND author_id = ? AND author_visible = 1 LIMIT 1').get(guildId, authorId)) return false;
  warnedAt.set(key, Date.now());
  return true;
}

// Checks and sends one confession or reply, from a DM or from the server.
// Returns { id, status: 'posted' | 'pending' }, or { status: 'confirm' } when
// the member must first be told reviewers will see their name. Throws a
// ConfessionError with the reason to show the member.
// fromDm: the sender's membership hasn't been seen, so it's checked.
export async function submitConfession(client, guildId, authorId, text, replyTo = null, { fromDm = false } = {}) {
  const cfg = getConfessionConfig(guildId);
  if (!cfg.enabled || !cfg.channel_id || isGuildBlocked(guildId)) throw new ConfessionError('That server doesn\'t have confessions turned on.');
  if (replyTo && !cfg.allow_replies) throw new ConfessionError('That server doesn\'t allow anonymous replies.');
  if (isBlacklisted(guildId, authorId)) throw new ConfessionError('You are not allowed to submit confessions in that server.');

  const min = replyTo ? 5 : 10;
  if (text.length < min) throw new ConfessionError(`Please write at least ${min} characters.`);
  if (text.length > 1000) throw new ConfessionError('Please keep it under 1000 characters.');
  // Refused quietly: no log, no strike, and staff aren't told. The filter's
  // usual log would name the author.
  if (hasFilteredWord(guildId, text)) throw new ConfessionError('It contains a word this server doesn\'t allow, so it wasn\'t sent. Only you can see this.');

  if (replyTo) {
    const original = getConfession(replyTo);
    if (!original || original.guild_id !== guildId || original.status !== 'posted') throw new ConfessionError(`Couldn't find confession #${replyTo} in that server.`);
  }

  if (fromDm) await checkMember(client, guildId, authorId);

  const held = !!(cfg.moderation && cfg.mod_channel_id);
  const authorVisible = held && !!cfg.show_author;
  if (authorVisible && needsAuthorWarning(guildId, authorId)) return { status: 'confirm' };

  const key = `${guildId}:${authorId}`;
  const waitMs = (lastSubmit.get(key) ?? 0) + SUBMIT_COOLDOWN_MS - Date.now();
  if (waitMs > 0) throw new ConfessionError(`Please wait ${Math.ceil(waitMs / 1000)} seconds before sending another one.`);
  lastSubmit.set(key, Date.now());
  for (const [k, at] of lastSubmit) if (Date.now() - at > SUBMIT_COOLDOWN_MS) lastSubmit.delete(k);

  const id = createConfession({ guildId, authorId, content: text, replyTo, authorVisible });

  // Replies are held for approval too. They used to skip it and post straight away.
  if (held) {
    // Still listed in b!confess pending and the dashboard if this post fails.
    await client.rest.post(`/channels/${cfg.mod_channel_id}/messages`, {
      body: {
        embeds: [{
          title: replyTo ? `📋  Pending Reply #${id} to Confession #${replyTo}` : `📋  Pending Confession #${id}`,
          description: text,
          color: 0xfbbf24,
          ...(authorVisible ? { fields: [{ name: 'Sent by', value: `<@${authorId}> \`${authorId}\`` }] } : {}),
          footer: { text: `Use ${process.env.PREFIX || 'b!'}confess approve ${id} or deny ${id}, or the dashboard's Confessions page` },
          timestamp: new Date().toISOString(),
        }],
        allowed_mentions: { parse: [] },
      },
    }).catch(() => {});
    return { id, status: 'pending', authorVisible };
  }

  // Raw REST, not client.channels.fetch() + channel.send(): confirmed in
  // production that pattern fails with "channel.send is not a function" for
  // at least one channel type on v2.0.1's SDK.
  const posted = await postConfession(client, guildId, { id, content: text, reply_to: replyTo, author_visible: 0 });
  if (!posted) {
    db.prepare('DELETE FROM confessions WHERE id = ?').run(id);
    lastSubmit.delete(key);
    throw new ConfessionError('Bloo couldn\'t post in the confession channel. Please let the server\'s staff know.');
  }
  setConfessionStatus(id, 'posted', posted.messageId, posted.threadId);
  return { id, status: 'posted' };
}

// A confession typed in the server is deleted by Bloo. These are the messages
// the delete logs must skip, because they would show who wrote it.
const hiddenDeletes = new Set();
export function hideConfessionDelete(messageId) {
  hiddenDeletes.add(messageId);
  setTimeout(() => hiddenDeletes.delete(messageId), 60_000).unref?.();
}
export function unhideConfessionDelete(messageId) {
  hiddenDeletes.delete(messageId);
}
export function isHiddenConfessionDelete(messageId) {
  return hiddenDeletes.has(messageId);
}

// Posts a pending confession to the confession channel.
export async function approveConfession(client, guildId, confessionId) {
  const c = pendingIn(guildId, confessionId);
  const { channel_id } = getConfessionConfig(guildId);
  if (!channel_id) throw new ConfessionError('No confession channel is set.');
  const posted = await postConfession(client, guildId, c);
  if (!posted) throw new ConfessionError('Couldn\'t post to the confession channel. Check Bloo can send messages and embeds there, and, in a forum, that the post tag is still there.');
  setConfessionStatus(c.id, 'posted', posted.messageId, posted.threadId);
  return { id: c.id, messageId: posted.messageId };
}

// Drops a pending confession without posting it. The author isn't told.
export function denyConfession(guildId, confessionId) {
  const c = pendingIn(guildId, confessionId);
  setConfessionStatus(c.id, 'denied', null);
  return { id: c.id };
}

export function listConfessionBlacklist(guildId) {
  return db.prepare('SELECT user_id FROM confession_blacklist WHERE guild_id = ?').all(guildId).map(r => r.user_id);
}

// Recent confessions for staff, without who wrote them.
export function listRecentConfessions(guildId, limit = 25) {
  return db.prepare(`
    SELECT id, content, reply_to, status, submitted_at FROM confessions
    WHERE guild_id = ? ORDER BY id DESC LIMIT ?
  `).all(guildId, limit);
}
