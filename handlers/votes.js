// ============================================================
//  handlers/votes.js
//
//  FluxerList votes and the perks they unlock. On FluxerList a vote is one
//  per person and lasts until the voter removes it. Bloo hears about votes
//  three ways:
//    - FluxerList webhooks (bot.voted, bot.vote_removed): the dashboard
//      checks each one's signature and adds it to fluxerlist_vote_inbox,
//      and drainInbox() below applies it within 30 seconds. No API calls.
//    - checkVote(): one person, live, when they run b!vote (cached 5 min).
//      Skipped while webhooks are arriving, since the local record is current.
//    - a poll of the whole voter list: every 30 minutes without webhooks,
//      once a day with them, as a safety net for a missed event.
//  FluxerList allows 3,000 API requests per 30 days per key. The 10-minute
//  poll alone was 4,320; it's now every 30 minutes (1,440) without webhooks.
//  Perks last while the vote stands: a Supporter mark on rank cards, the
//  vote-only card theme, an optional Supporter role in the support server,
//  and an optional thank-you post. FluxerList's only rule is no faked votes
//  (bots, scripts, fake accounts); rewarding real voters is fine.
//
//  .env: FLUXERLIST_API_KEY and FLUXER_CLIENT_ID (required for any of this);
//  VOTE_THANKS_WEBHOOK_URL, VOTE_SUPPORT_GUILD_ID, VOTE_SUPPORTER_ROLE_ID
//  (optional extras).
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';

const API = 'https://fluxerlist.com/api/v1';
// Without webhooks: 30 minutes is 1,440 requests a month, inside FluxerList's
// 3,000 per 30 days with room for b!vote checks and the server count.
const POLL_MS = 30 * 60 * 1000;
const CHECK_CACHE_MS = 5 * 60 * 1000;

db.exec(`
  CREATE TABLE IF NOT EXISTS fluxerlist_voters (
    user_id     TEXT PRIMARY KEY,
    username    TEXT,
    voted_at    TEXT,
    active      INTEGER NOT NULL DEFAULT 1,
    thanked     INTEGER NOT NULL DEFAULT 0,
    first_seen  INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at  INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE TABLE IF NOT EXISTS fluxerlist_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- Webhook events waiting for the bot. event_id is FluxerList's webhook-id,
  -- reused on retries, so a retried event is ignored (kept 3 days).
  CREATE TABLE IF NOT EXISTS fluxerlist_vote_inbox (
    event_id    TEXT PRIMARY KEY,
    type        TEXT NOT NULL,
    user_id     TEXT NOT NULL,
    username    TEXT,
    voted_at    TEXT,
    received_at INTEGER NOT NULL DEFAULT (unixepoch()),
    done        INTEGER NOT NULL DEFAULT 0
  );
`);

const q = {
  get:      db.prepare(`SELECT * FROM fluxerlist_voters WHERE user_id = ?`),
  upsert:   db.prepare(`INSERT INTO fluxerlist_voters (user_id, username, voted_at, active, thanked) VALUES (?, ?, ?, 1, ?)
                        ON CONFLICT (user_id) DO UPDATE SET username = COALESCE(excluded.username, username), voted_at = COALESCE(excluded.voted_at, voted_at), active = 1, updated_at = unixepoch()`),
  thanked:  db.prepare(`UPDATE fluxerlist_voters SET thanked = 1 WHERE user_id = ?`),
  deactivate: db.prepare(`UPDATE fluxerlist_voters SET active = 0, updated_at = unixepoch() WHERE user_id = ?`),
  active:   db.prepare(`SELECT user_id FROM fluxerlist_voters WHERE active = 1`),
  count:    db.prepare(`SELECT COUNT(*) c FROM fluxerlist_voters WHERE active = 1`),
  meta:     db.prepare(`SELECT value FROM fluxerlist_meta WHERE key = ?`),
  setMeta:  db.prepare(`INSERT INTO fluxerlist_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`),
};

const botId = () => process.env.FLUXER_CLIENT_ID || null;
export const votingConfigured = () => !!(process.env.FLUXERLIST_API_KEY && botId());
// The listing's short link when one is set (official Bloo: /bots/bloo), else
// the ID-based link, which works for any bot.
const OFFICIAL_BOT_ID = '1472435781846110256';
export const voteUrl = () => {
  if (process.env.FLUXERLIST_BOT_URL) return process.env.FLUXERLIST_BOT_URL.trim();
  if (botId() === OFFICIAL_BOT_ID) return 'https://fluxerlist.com/bots/bloo';
  return botId() ? `https://fluxerlist.com/bots/${botId()}` : null;
};

async function api(path) {
  const res = await fetch(API + path, {
    headers: { Authorization: `Bearer ${process.env.FLUXERLIST_API_KEY}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 429) {
    const body = await res.json().catch(() => ({}));
    throw Object.assign(new Error('FluxerList rate limit'), { retryAt: body.reset ?? Date.now() + 60_000 });
  }
  if (!res.ok) throw new Error(`FluxerList answered ${res.status}`);
  return res.json();
}

// ─── Perks ────────────────────────────────────────────────────────────────────
// Read by card rendering, so it's a plain local lookup, never a network call.
export function isSupporter(userId) {
  return !!q.get.get(String(userId))?.active;
}

async function setSupportRole(client, userId, give) {
  const guild = process.env.VOTE_SUPPORT_GUILD_ID, role = process.env.VOTE_SUPPORTER_ROLE_ID;
  if (!client || !guild || !role) return;
  const path = `/guilds/${guild}/members/${userId}/roles/${role}`;
  try {
    if (give) await client.rest.put(path); else await client.rest.delete(path);
  } catch (err) {
    // Not in the support server, or Bloo's role sits below the Supporter role.
    if (!/404|Unknown Member/i.test(err.message)) logger.debug(`[VOTES] Supporter role ${give ? 'give' : 'remove'} failed for ${userId}: ${err.message}`);
  }
}

async function postThanks(userId, username) {
  const url = process.env.VOTE_THANKS_WEBHOOK_URL;
  if (!url) return;
  const total = q.count.get().c;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'Bloo',
      avatar_url: process.env.BLOO_PFP_URL || undefined,
      content: `💚 Thanks <@${userId}> for voting for Bloo! That's **${total}** supporter${total === 1 ? '' : 's'} so far.${voteUrl() ? ` Vote too: <${voteUrl()}>` : ''}`,
      allowed_mentions: { parse: [] }, // shows the name without pinging
    }),
    signal: AbortSignal.timeout(8000),
  }).catch(err => logger.debug(`[VOTES] Thank-you post failed: ${err.message}`));
}

// A vote Bloo hasn't seen as active before: record it, give the role, and
// thank them once (unless this is the first-ever read, see pollVotes).
async function welcomeVoter(client, userId, username, votedAt, { thank = true } = {}) {
  const before = q.get.get(userId);
  q.upsert.run(userId, username ?? null, votedAt ?? null, thank ? 0 : 1);
  if (before?.active) return;
  await setSupportRole(client, userId, true);
  if (thank && !before?.thanked) {
    q.thanked.run(userId);
    await postThanks(userId, username);
  }
}

async function dropVoter(client, userId) {
  q.deactivate.run(userId);
  await setSupportRole(client, userId, false);
}

// ─── Webhooks ─────────────────────────────────────────────────────────────────
// Called by the dashboard (dashboard/routes/fluxerlistWebhook.js) after it
// has checked the signature. Only votes for this bot are kept.
const inboxQ = {
  add:   db.prepare(`INSERT OR IGNORE INTO fluxerlist_vote_inbox (event_id, type, user_id, username, voted_at) VALUES (?, ?, ?, ?, ?)`),
  todo:  db.prepare(`SELECT * FROM fluxerlist_vote_inbox WHERE done = 0 ORDER BY received_at LIMIT 50`),
  done:  db.prepare(`UPDATE fluxerlist_vote_inbox SET done = 1 WHERE event_id = ?`),
  prune: db.prepare(`DELETE FROM fluxerlist_vote_inbox WHERE received_at < unixepoch() - 3 * 86400`),
};
export function recordWebhookEvent(evt) {
  if (!evt || !['bot.voted', 'bot.vote_removed'].includes(evt.type) || evt.test) return 'ignored';
  const d = evt.data ?? {};
  if (botId() && String(d.bot?.fluxer_bot_id ?? '') !== String(botId())) return 'ignored'; // another listing
  const userId = String(d.voter?.fluxer_id ?? '');
  if (!/^\d{15,22}$/.test(userId)) return 'ignored';
  const added = inboxQ.add.run(String(evt.id), evt.type, userId, d.voter?.username ?? null, d.last_voted_at ?? evt.created_at ?? null).changes;
  q.setMeta.run('webhook_last', String(Date.now()));
  return added ? 'queued' : 'duplicate';
}

// Webhooks count as working when one arrived in the last 2 days.
export function webhooksActive() {
  const last = Number(q.meta.get('webhook_last')?.value ?? 0);
  return Date.now() - last < 2 * 86400_000;
}

export async function drainInbox(client) {
  for (const e of inboxQ.todo.all()) {
    try {
      if (e.type === 'bot.voted') await welcomeVoter(client, e.user_id, e.username, e.voted_at);
      else if (isSupporter(e.user_id)) await dropVoter(client, e.user_id);
      checked.delete(e.user_id);
    } catch (err) { logger.debug(`[VOTES] Webhook event ${e.event_id} failed: ${err.message}`); }
    inboxQ.done.run(e.event_id);
  }
  inboxQ.prune.run();
}

// ─── On demand (b!vote) ───────────────────────────────────────────────────────
const checked = new Map(); // userId -> { at, voted }
export async function checkVote(client, userId, username = null) {
  if (!votingConfigured()) return { voted: isSupporter(userId), votes: null, offline: true };
  // Webhooks keep the local record current, so no API call is needed.
  if (webhooksActive()) return { voted: isSupporter(userId), votes: null };
  const hit = checked.get(userId);
  if (hit && Date.now() - hit.at < CHECK_CACHE_MS) return hit;
  try {
    const r = await api(`/bots/${botId()}/check?fluxerId=${encodeURIComponent(userId)}`);
    const result = { at: Date.now(), voted: !!r.voted, votes: r.votes ?? null };
    checked.set(userId, result);
    if (result.voted && !isSupporter(userId)) await welcomeVoter(client, userId, username, null);
    if (!result.voted && isSupporter(userId)) await dropVoter(client, userId);
    return result;
  } catch (err) {
    logger.debug(`[VOTES] Vote check failed: ${err.message}`);
    return { voted: isSupporter(userId), votes: null, offline: true };
  }
}

// ─── Poll the full voter list ─────────────────────────────────────────────────
let retryAt = 0;
export async function pollVotes(client) {
  if (!votingConfigured() || Date.now() < retryAt) return null;
  const voters = [];
  let total = null;
  try {
    for (let page = 1; page <= 200; page++) {
      const r = await api(`/bots/${botId()}/voters?limit=100&page=${page}`);
      total = r.total;
      voters.push(...(r.voters ?? []));
      if (!r.voters?.length || voters.length >= total) break;
    }
  } catch (err) {
    if (err.retryAt) retryAt = err.retryAt;
    logger.debug(`[VOTES] Voter list fetch failed: ${err.message}`);
    return null;
  }
  // The very first read only records who has already voted: no thank-you
  // flood for votes cast before this feature existed.
  const firstRun = !q.meta.get('seeded');
  const now = new Set();
  for (const v of voters) {
    if (!v.fluxerId) continue;
    now.add(v.fluxerId);
    await welcomeVoter(client, v.fluxerId, v.username, v.votedAt, { thank: !firstRun });
  }
  if (firstRun) q.setMeta.run('seeded', String(Date.now()));
  // Only take perks away after a complete read, so a partial or failed fetch
  // can never strip everyone's Supporter status.
  let removed = 0;
  if (total != null && voters.length >= total) {
    for (const { user_id } of q.active.all()) {
      if (!now.has(user_id)) { await dropVoter(client, user_id); removed++; }
    }
  }
  return { total, seen: voters.length, removed, firstRun };
}

let _timer = null, _inboxTimer = null, _lastPoll = 0;
const DAILY_MS = 24 * 3600_000;
export function startVotePoller(client) {
  if (_timer || !votingConfigured()) return;
  // With webhooks arriving, the full list is only read once a day.
  const run = () => {
    if (webhooksActive() && Date.now() - _lastPoll < DAILY_MS) return;
    _lastPoll = Date.now();
    pollVotes(client).catch(err => logger.warn('[VOTES] Poll failed:', err.message));
  };
  setTimeout(run, 30_000); // after boot settles
  _timer = setInterval(run, POLL_MS);
  _inboxTimer = setInterval(() => drainInbox(client).catch(err => logger.warn('[VOTES] Inbox failed:', err.message)), 30_000);
  _inboxTimer.unref?.();
  logger.info('[VOTES] FluxerList votes started: webhook inbox every 30s, voter list every 30m (daily while webhooks arrive).');
}
