// ============================================================
//  handlers/stickyMessages.js
//
//  Sticky messages (asked for by Aplyet#5424 and gatomutualista#3860): a
//  message that stays at the bottom
//  of a channel. When people talk, Bloo posts it again below them and
//  deletes the old copy. One per channel, up to MAX_PER_GUILD per server.
//  The text is either typed in, or one of the server's saved Embed Messages
//  (handlers/embedMessages.js), so the embed editor is reused.
//  Shared by b!sticky and the dashboard's Sticky Messages page.
//
//  Kept cheap on purpose (Fluxer's request limits): Bloo waits until the
//  channel has been quiet for the sticky's delay (delay_s, 5 to 60 seconds,
//  set per sticky) before reposting, at most MAX_WAIT_MS (or the delay, if
//  longer) into a busy stretch, and never closer together than the delay. A
//  busy channel costs two requests (post + delete) every 30 seconds at
//  most, not two per message.
//
//  Loops: Bloo's own sticky post must never trigger another repost. It's
//  ignored by message ID, and while a repost is being sent (before the new
//  ID is known) every Bloo message in that channel is ignored too.
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';
import { getEmbedMessage, buildPayload } from './embedMessages.js';
import { isGuildBlocked } from './guildBlacklist.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS sticky_messages (
    channel_id    TEXT    PRIMARY KEY,
    guild_id      TEXT    NOT NULL,
    content       TEXT,
    embed_id      INTEGER,
    message_id    TEXT,
    paused        INTEGER NOT NULL DEFAULT 0,
    paused_reason TEXT,
    delay_s       INTEGER NOT NULL DEFAULT 5,
    created_by    TEXT,
    created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at    INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_sticky_messages_guild ON sticky_messages (guild_id);
`);
// Tables made before the delay setting existed.
try { db.exec('ALTER TABLE sticky_messages ADD COLUMN delay_s INTEGER NOT NULL DEFAULT 5'); } catch { /* already there */ }

export class StickyError extends Error {}

export const MAX_PER_GUILD = 5;
export const MAX_CONTENT = 2000;
// How long the channel must be quiet before Bloo reposts, per sticky.
export const MIN_DELAY_S = 5;
export const MAX_DELAY_S = 60;
export const DEFAULT_DELAY_S = 5;
const MAX_WAIT_MS = 30_000;

const q = {
  get:    db.prepare('SELECT * FROM sticky_messages WHERE channel_id = ?'),
  list:   db.prepare('SELECT * FROM sticky_messages WHERE guild_id = ? ORDER BY created_at'),
  count:  db.prepare('SELECT COUNT(*) n FROM sticky_messages WHERE guild_id = ?'),
  upsert: db.prepare(`
    INSERT INTO sticky_messages (channel_id, guild_id, content, embed_id, delay_s, created_by)
    VALUES (@channel_id, @guild_id, @content, @embed_id, @delay_s, @created_by)
    ON CONFLICT (channel_id) DO UPDATE SET content = excluded.content, embed_id = excluded.embed_id,
      delay_s = excluded.delay_s, paused = 0, paused_reason = NULL, updated_at = unixepoch()`),
  delay:  db.prepare('UPDATE sticky_messages SET delay_s = ?, updated_at = unixepoch() WHERE channel_id = ?'),
  setMsg: db.prepare('UPDATE sticky_messages SET message_id = ?, updated_at = unixepoch() WHERE channel_id = ?'),
  pause:  db.prepare('UPDATE sticky_messages SET paused = ?, paused_reason = ?, updated_at = unixepoch() WHERE channel_id = ?'),
  del:    db.prepare('DELETE FROM sticky_messages WHERE channel_id = ?'),
};

const own = (guildId, channelId) => {
  const r = q.get.get(String(channelId));
  return r && r.guild_id === guildId ? r : null;
};

export function getSticky(guildId, channelId) { return own(guildId, channelId); }
export function listStickies(guildId) { return q.list.all(guildId); }

// What Bloo posts. Never pings: it's posted again and again.
export function stickyPayload(row) {
  if (row.embed_id) {
    const em = getEmbedMessage(row.guild_id, row.embed_id);
    if (!em) return null;
    const p = buildPayload({ ...em, fields: JSON.stringify(em.fields ?? []) });
    return { ...p, allowed_mentions: { parse: [] } };
  }
  return row.content ? { content: row.content, allowed_mentions: { parse: [] } } : null;
}

/**
 * The delay in seconds from what someone typed: 10, "10s", "1m". Throws a
 * StickyError outside MIN_DELAY_S..MAX_DELAY_S.
 */
export function parseDelay(raw) {
  const m = /^\s*(\d+)\s*(s|sec|secs|seconds?|m|min|minutes?)?\s*$/i.exec(String(raw ?? ''));
  const n = m ? Number(m[1]) * (/^m/i.test(m[2] ?? '') ? 60 : 1) : NaN;
  if (!Number.isInteger(n) || n < MIN_DELAY_S || n > MAX_DELAY_S) {
    throw new StickyError(`The delay has to be ${MIN_DELAY_S} to ${MAX_DELAY_S} seconds.`);
  }
  return n;
}

/**
 * Create or replace a channel's sticky. Give content (text) or embedId.
 * delayS is optional: a new sticky gets DEFAULT_DELAY_S, a replaced one
 * keeps its delay.
 */
export function setSticky(guildId, channelId, { content = null, embedId = null, delayS = null } = {}, by = null) {
  const text = content == null ? null : String(content).replace(/\r\n/g, '\n').trim();
  if (embedId != null) {
    if (!getEmbedMessage(guildId, embedId)) throw new StickyError(`No saved embed message #${embedId} in this server.`);
  } else if (!text) {
    throw new StickyError('Give the sticky some text, or a saved embed message.');
  } else if (text.length > MAX_CONTENT) {
    throw new StickyError(`A sticky message can be up to ${MAX_CONTENT} characters.`);
  }
  if (!own(guildId, channelId) && q.count.get(guildId).n >= MAX_PER_GUILD) {
    throw new StickyError(`A server can have up to ${MAX_PER_GUILD} sticky messages. Remove one first.`);
  }
  const existing = q.get.get(String(channelId));
  if (existing && existing.guild_id !== guildId) throw new StickyError('That channel isn\'t in this server.');
  const delay = delayS != null ? parseDelay(delayS) : (existing?.delay_s ?? DEFAULT_DELAY_S);
  q.upsert.run({ channel_id: String(channelId), guild_id: guildId, content: embedId != null ? null : text, embed_id: embedId != null ? Number(embedId) : null, delay_s: delay, created_by: by });
  return own(guildId, channelId);
}

/** Change how long the channel must be quiet before Bloo reposts. */
export function setStickyDelay(guildId, channelId, raw) {
  if (!own(guildId, channelId)) throw new StickyError('That channel has no sticky message.');
  q.delay.run(parseDelay(raw), String(channelId));
  return own(guildId, channelId);
}

export function setStickyPaused(guildId, channelId, paused) {
  if (!own(guildId, channelId)) throw new StickyError('That channel has no sticky message.');
  q.pause.run(paused ? 1 : 0, paused ? 'Paused by staff' : null, String(channelId));
  return own(guildId, channelId);
}

/** Remove a channel's sticky and its posted copy. */
export async function removeSticky(client, guildId, channelId) {
  const r = own(guildId, channelId);
  if (!r) throw new StickyError('That channel has no sticky message.');
  q.del.run(r.channel_id);
  const st = states.get(r.channel_id);
  if (st?.timer) clearTimeout(st.timer);
  states.delete(r.channel_id);
  if (r.message_id) await client.rest.delete(`/channels/${r.channel_id}/messages/${r.message_id}`).catch(() => {});
  return r;
}

// ── Reposting ────────────────────────────────────────────────────────────────
const states = new Map(); // channelId -> { timer, firstAt, posting, lastPostAt }
const stateOf = ch => { let s = states.get(ch); if (!s) states.set(ch, s = { timer: null, firstAt: null, posting: false, lastPostAt: 0 }); return s; };

/** Called for every message in a server (bots included). */
export function onStickyChannelMessage(client, message) {
  const ch = message?.channelId;
  if (!message?.guildId || !ch) return;
  const row = q.get.get(String(ch));
  if (!row || row.paused || row.guild_id !== message.guildId) return;
  if (message.id === row.message_id) return;
  const st = stateOf(row.channel_id);
  if (message.author?.id && message.author.id === client.user?.id && st.posting) return;
  schedule(client, row.channel_id, row.delay_s);
}

// Kept in range even if the column was edited by hand.
const delayMs = s => Math.min(MAX_DELAY_S, Math.max(MIN_DELAY_S, Number(s) || DEFAULT_DELAY_S)) * 1000;

function schedule(client, ch, delayS) {
  const st = stateOf(ch);
  const now = Date.now();
  const quiet = delayMs(delayS);
  st.firstAt ??= now;
  if (st.timer) clearTimeout(st.timer);
  const wait = Math.max(
    Math.min(quiet, Math.max(MAX_WAIT_MS, quiet) - (now - st.firstAt)),
    st.lastPostAt + quiet - now,
    0,
  );
  st.timer = setTimeout(() => { repostSticky(client, ch).catch(() => {}); }, wait);
  st.timer.unref?.();
}

/** Repost soon (debounced), e.g. after setting or resuming a sticky. */
export function bumpSticky(client, channelId) {
  const row = q.get.get(String(channelId));
  if (row) schedule(client, row.channel_id, row.delay_s);
}

const statusOf = err => err?.statusCode ?? err?.status;

/** Post the sticky again at the bottom now, and remove the old copy. */
export async function repostSticky(client, ch) {
  const st = stateOf(ch);
  st.timer = null; st.firstAt = null;
  const row = q.get.get(String(ch));
  if (!row || row.paused || isGuildBlocked(row.guild_id)) return { posted: false };
  if (st.posting) { schedule(client, ch, row.delay_s); return { posted: false }; }

  const payload = stickyPayload(row);
  if (!payload) {
    q.pause.run(1, 'Its saved embed message was deleted', ch);
    return { posted: false, paused: true };
  }
  st.posting = true;
  try {
    const msg = await client.rest.post(`/channels/${ch}/messages`, { body: payload });
    if (msg?.id) q.setMsg.run(msg.id, ch);
    if (row.message_id && row.message_id !== msg?.id) {
      await client.rest.delete(`/channels/${ch}/messages/${row.message_id}`).catch(() => {});
    }
    return { posted: true, messageId: msg?.id ?? null };
  } catch (err) {
    const status = statusOf(err);
    if (status === 404) {
      // The channel is gone: nothing left to stick to.
      q.del.run(ch);
      states.delete(ch);
      logger.info(`[STICKY] Channel ${ch} in ${row.guild_id} no longer exists; sticky removed.`);
      return { posted: false, removed: true };
    }
    if (status === 403) {
      q.pause.run(1, 'Bloo can\'t post in that channel (it needs View Channel and Send Messages, plus Embed Links for an embed)', ch);
      logger.info(`[STICKY] Paused ${ch} in ${row.guild_id}: missing permissions.`);
      return { posted: false, paused: true };
    }
    logger.warn(`[STICKY] Repost in ${ch} failed: ${err?.message ?? err}`);
    return { posted: false, error: err?.message ?? String(err) };
  } finally {
    st.posting = false;
    st.lastPostAt = Date.now();
  }
}
