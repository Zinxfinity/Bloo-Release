// ─── Posting a log entry ──────────────────────────────────────────────────────
// postLog() checks the kind is switched on, works out where it goes (the
// group's channel, else the log channel; in a forum, that group's post),
// draws it in the server's style and sends it. One queue per destination, so
// entries arrive in order and a burst doesn't all go at once.
import logger from '../../utils/logger.js';
import { handle as guardHandle, clear as guardClear } from '../permissionGuard.js';
import { KIND, LOG_GROUPS } from './kinds.js';
import {
  kindOn, logStyle, destinationFor, groupChannel, setGroupChannel, clearMainChannel,
  forumPost, setForumPost, clearForumPost, isIgnoredChannel,
} from './settings.js';
import { renderEntry } from './render.js';
import { channelScope } from '../../utils/messageScope.js';

const FORUM_TYPES = new Set([15, 16]);

// ── A burst limit for the busy kinds ─────────────────────────────────────
// A server rebuilt from a template, or a bot making 200 channels, shouldn't
// turn into 200 log posts at once. Per server, per group, per minute.
const PER_MINUTE = { structure: 40, server: 40, community: 40, voice: 30 };
const budget = new Map(); // `${guildId}:${group}` -> { minute, count, skipped }
function allowed(guildId, group) {
  const cap = PER_MINUTE[group];
  if (!cap) return true;
  const minute = Math.floor(Date.now() / 60_000);
  const key = `${guildId}:${group}`;
  const b = budget.get(key);
  if (!b || b.minute !== minute) { budget.set(key, { minute, count: 1, skipped: 0 }); if (budget.size > 5000) budget.delete(budget.keys().next().value); return true; }
  if (++b.count <= cap) return true;
  b.skipped++;
  return false;
}

// ── Channel types (forums get posts) ─────────────────────────────────────
const typeCache = new Map(); // channelId -> { type, at }
async function channelType(client, channelId) {
  const cached = client.channels?.cache?.get?.(channelId)?.type;
  if (cached != null) return cached;
  const hit = typeCache.get(channelId);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.type;
  const ch = await client.rest.get(`/channels/${channelId}`).catch(() => null);
  const type = ch?.type ?? 0;
  typeCache.set(channelId, { type, at: Date.now() });
  if (typeCache.size > 2000) typeCache.delete(typeCache.keys().next().value);
  return type;
}

// The group's post in a forum, made the first time it's needed. If the forum
// insists on a tag, the one named like the group is used, else the first.
const making = new Map(); // `${forumId}:${group}` -> Promise<threadId>
async function postIn(client, guildId, forumId, group) {
  const known = forumPost(guildId, forumId, group);
  if (known) return known;
  const key = `${forumId}:${group}`;
  if (making.has(key)) return making.get(key);
  const job = (async () => {
    const g = LOG_GROUPS[group];
    const message = { content: `📋 **${g.post}**\n${g.about}\n-# Bloo posts these logs here. If this post is deleted, Bloo starts a new one.`, allowed_mentions: { parse: [] } };
    let post = await client.rest.post(`/channels/${forumId}/threads`, { body: { name: g.post, message } }).catch(err => err);
    if (post instanceof Error && /tag/i.test(post.message ?? '')) {
      const forum = await client.rest.get(`/channels/${forumId}`).catch(() => null);
      const tags = forum?.available_tags ?? [];
      const tag = tags.find(t => String(t.name).toLowerCase().includes(g.label.split(' ')[0].toLowerCase())) ?? tags[0];
      if (tag) post = await client.rest.post(`/channels/${forumId}/threads`, { body: { name: g.post, message, applied_tags: [String(tag.id)] } }).catch(err => err);
    }
    if (post instanceof Error) throw post;
    setForumPost(guildId, forumId, group, post.id);
    return post.id;
  })();
  making.set(key, job);
  try { return await job; } finally { making.delete(key); }
}

const isGone = err => [404, 10003].includes(err?.status ?? err?.statusCode) || /unknown channel|not found/i.test(err?.message ?? '');
const isArchived = err => /archiv/i.test(err?.message ?? '');

// ── Sending ──────────────────────────────────────────────────────────────
const queues = new Map();
function queue(target, fn) {
  const prev = queues.get(target) ?? Promise.resolve();
  const next = prev.then(fn).catch(() => {});
  queues.set(target, next);
  next.finally(() => { if (queues.get(target) === next) queues.delete(target); });
  return next;
}

async function send(client, guildId, group, destId, body) {
  if (!FORUM_TYPES.has(await channelType(client, destId))) {
    return client.rest.post(`/channels/${destId}/messages`, { body });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const threadId = await postIn(client, guildId, destId, group);
    try {
      return await client.rest.post(`/channels/${threadId}/messages`, { body });
    } catch (err) {
      if (isGone(err) && attempt === 0) { clearForumPost(guildId, destId, group); continue; } // post deleted: start a new one
      if (isArchived(err) && attempt === 0) { await client.rest.patch(`/channels/${threadId}`, { body: { archived: false } }).catch(() => {}); continue; }
      throw err;
    }
  }
  return null;
}

// entry: see render.js. Options: where (the channel it happened in, for the
// ignore list), force (post even if the kind is off; used by tests).
export async function postLog(client, guildId, kind, entry, { where = null, force = false } = {}) {
  const k = KIND[kind];
  if (!k || !guildId) return false;
  if (!force && !kindOn(guildId, kind)) return false;
  // A thread or forum post counts as its parent channel for the ignore list.
  if (where && channelScope(client, where).some(id => isIgnoredChannel(guildId, id))) return false;
  const destId = destinationFor(guildId, k.group);
  if (!destId) return false;
  if (!allowed(guildId, k.group)) return false;
  const body = { ...renderEntry(logStyle(guildId), entry), allowed_mentions: { parse: [] } };
  const own = groupChannel(guildId, k.group) === destId;
  await queue(destId, async () => {
    try {
      await send(client, guildId, k.group, destId, body);
      guardClear('MSGLOG', own ? `${guildId}:${k.group}` : guildId);
    } catch (err) {
      // Three failures in a row on a channel Bloo can't use switches it off,
      // like the old message log did.
      guardHandle('MSGLOG', own ? `${guildId}:${k.group}` : guildId, destId, err,
        () => (own ? setGroupChannel(guildId, k.group, null) : clearMainChannel(guildId)));
      logger.warn(`[LOGS] ${kind} log failed in ${guildId}: ${err?.message ?? err}`);
    }
  });
  return true;
}

// Shown in b!modlog status and on the dashboard.
export const skippedBursts = () => [...budget.entries()].filter(([, b]) => b.skipped).map(([key, b]) => ({ key, skipped: b.skipped }));
