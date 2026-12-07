// ─── Post to a status webhook, then publish it ────────────────────────────────
// Bloo's outage and status posts go to webhooks in its own server. When that
// channel is an announcement channel, publishing the post sends it on to
// every channel that follows it, so other servers hear about a Bloo or Fluxer
// outage without anyone reposting it (2026-11-16).
//
// Publishing is Fluxer's crosspost endpoint, called with the bot token over
// plain REST, so it also works from watchdog.js while the bot itself is down.
// Fluxer's rules (docs.fluxer.com/http-api/messages, crosspost message):
//   - the channel must be an announcement channel; a normal channel just
//     isn't published, and that's remembered so it isn't asked again
//   - the bot needs Send Messages and Manage Messages there (a webhook's
//     post counts as someone else's message)
//   - a channel can publish 10 messages in a row, then one every 6 minutes;
//     a post that hits that waits in a queue and is retried
//
// .env: STATUS_PUBLISH=off turns publishing off (posting carries on).
// Used by handlers/statusAnnouncer.js (status page incidents and maintenance),
// handlers/fluxerStatusMonitor.js (Fluxer incidents) and watchdog.js (Bloo
// down / back up). Routine boot and shutdown posts are not published.
import { restBase } from '../config/instance.js';

const RETRY_MS = 6.5 * 60_000;   // Fluxer allows one publish every 6 minutes once the burst is used
const GIVE_UP_MS = 2 * 3600_000; // an outage notice two hours late is more noise than news
const notAnnouncement = new Set(); // channel ids Fluxer said aren't announcement channels
const queue = [];                  // { channelId, messageId, label, since }
let timer = null;

export const publishingOn = () => String(process.env.STATUS_PUBLISH ?? 'on').toLowerCase() !== 'off';
const say = (log, ...a) => { const l = log?.warn ? log : console; l.warn(...a); };

// Publish one message. Returns 'published', 'skipped', 'queued' or 'failed'.
export async function publishMessage(channelId, messageId, { label = 'status post', log = null, fromQueue = false } = {}) {
  if (!publishingOn() || !channelId || !messageId) return 'skipped';
  if (notAnnouncement.has(channelId)) return 'skipped';
  const token = process.env.FLUXER_BOT_TOKEN;
  if (!token) return 'skipped';
  let res;
  try {
    res = await fetch(`${restBase()}/channels/${channelId}/messages/${messageId}/crosspost`, {
      method: 'POST',
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    // Fluxer unreachable (the outage itself, often): try again later.
    if (!fromQueue) enqueue(channelId, messageId, label);
    say(log, `[PUBLISH] Couldn't reach Fluxer to publish the ${label}, will retry: ${err.message}`);
    return 'queued';
  }
  if (res.ok) return 'published';
  const body = await res.json().catch(() => ({}));
  const code = body?.code ?? '';
  if (code === 'MESSAGE_ALREADY_CROSSPOSTED') return 'published';
  if (code === 'ANNOUNCEMENT_CHANNEL_REQUIRED') {
    notAnnouncement.add(channelId);
    say(log, `[PUBLISH] Channel ${channelId} isn't an announcement channel, so ${label}s there aren't published. Make it an announcement channel to let other servers follow it.`);
    return 'skipped';
  }
  if (res.status === 429 || code === 'MESSAGE_CROSSPOST_RATE_LIMITED' || res.status >= 500) {
    if (!fromQueue) enqueue(channelId, messageId, label);
    say(log, `[PUBLISH] Fluxer said wait (${res.status} ${code}), the ${label} will be published in a few minutes.`);
    return 'queued';
  }
  say(log, `[PUBLISH] Publishing the ${label} failed: ${res.status} ${code}${res.status === 403 ? ' (Bloo needs Send Messages and Manage Messages in that channel)' : ''}`);
  return 'failed';
}

function enqueue(channelId, messageId, label) {
  if (queue.some(q => q.messageId === messageId)) return;
  queue.push({ channelId, messageId, label, since: Date.now() });
  if (!timer) { timer = setInterval(drain, RETRY_MS); timer.unref?.(); }
}

// Oldest first, one per channel per round (Fluxer's limit is per channel).
// Runs on its own timer; exported so it can be run straight away too.
export const pendingPublishes = () => queue.length;
export async function retryPublishing() { await drain(); return queue.length; }
async function drain() {
  const now = Date.now();
  const tried = new Set();
  for (const q of [...queue]) {
    if (now - q.since > GIVE_UP_MS) { queue.splice(queue.indexOf(q), 1); continue; }
    if (tried.has(q.channelId)) continue;
    tried.add(q.channelId);
    const r = await publishMessage(q.channelId, q.messageId, { label: q.label, fromQueue: true });
    if (r !== 'queued') queue.splice(queue.indexOf(q), 1);
  }
  if (!queue.length && timer) { clearInterval(timer); timer = null; }
}

// POST to a webhook and publish the result. `payload` is the webhook body.
// Returns the posted message (or null). Never throws.
export async function postAndPublish(webhookUrl, payload, { publish = true, label = 'status post', log = null } = {}) {
  if (!webhookUrl) return null;
  let msg = null;
  try {
    const url = webhookUrl.includes('?') ? `${webhookUrl}&wait=true` : `${webhookUrl}?wait=true`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) { say(log, `[PUBLISH] Webhook answered ${res.status} for the ${label}`); return null; }
    msg = await res.json().catch(() => null);
  } catch (err) {
    say(log, `[PUBLISH] Couldn't post the ${label}: ${err.message}`);
    return null;
  }
  if (publish && msg?.id && msg?.channel_id) await publishMessage(msg.channel_id, msg.id, { label, log });
  return msg;
}
