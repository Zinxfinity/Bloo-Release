// ─── Fluxer request guard ────────────────────────────────────────────────────
// Fluxer rate limits by IP address, and the bot, the dashboard and the
// watchdog all share the server's address. A burst from any one of them (the
// old startup sweeps, a restart loop) got the whole server blocked for close
// to an hour, and the libraries involved slept through those 429s silently.
//
// Every process installs this once at startup. It then sees every request
// that process sends to Fluxer's API, both the library's (installRestGuard)
// and our own fetch() calls (installFetchGuard), and:
//   - paces them, FLUXER_MAX_RPS per process (default 20 a second). Fluxer
//     raised Bloo's global limit to 1,200 a second on 17 November 2026 (the
//     usual limit for a bot is 50); per-route limits stayed as they were, and
//     those are what the pauses below protect. It was 3 a second before,
//     after the November blocks. The dashboard defaults to 1 a second
//     (FLUXER_MAX_RPS_DASHBOARD): much of its traffic uses members' own
//     logins, which keep Fluxer's normal limits,
//   - sends at most 1 a second while any route is paused and for 2 minutes
//     after, because going straight back to full speed got a 10-minute block
//     extended to 30 minutes and then 60,
//   - on a long 429 (30s or more), pauses that route ("GET /guilds/:id") in
//     every process on this machine until Fluxer's retry-after has passed.
//     Fluxer says which limit it was (X-RateLimit-Scope: global, user or
//     shared) and names the route's bucket (X-RateLimit-Bucket); a global one
//     pauses every route. Only when a 429 doesn't say (older answers) do long
//     429s on 3 different routes within 10 minutes count as global. Paused
//     requests fail at once without touching the network, so a block can't be
//     extended by our own retries, while routes Fluxer is still serving keep
//     working. The log line names the scope and bucket, which is what the
//     Fluxer team asks for when a 429 needs looking into,
//   - keeps bot-token GETs for a server, its roles or its channels for 15s,
//     so one dashboard page load doesn't ask for the same thing repeatedly,
//   - logs a count of what was sent, by route, every 15 minutes, plus the
//     busiest channel when one took 50 or more messages.
import { readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { apiHosts, isCustomInstance, INSTANCE_ORIGIN } from '../config/instance.js';

// Shared by every Bloo process on this machine talking to the same instance
// (Fluxer limits by IP). Another instance has its own limits, so its own file.
const PAUSE_FILE      = join(tmpdir(), isCustomInstance()
  ? `bloo-fluxer-pause-${INSTANCE_ORIGIN.replace(/^https?:\/\//, '').replace(/[^a-z0-9.-]/gi, '_')}.json`
  : 'bloo-fluxer-pause.json');
const LONG_LIMIT_MS   = 30_000;
const ESCALATE_ROUTES = 3;
const ESCALATE_WINDOW = 10 * 60_000;
// Per-process rate. FLUXER_MAX_RPS_<NAME> (the name the process installs the
// guard with, e.g. FLUXER_MAX_RPS_DASHBOARD) wins over FLUXER_MAX_RPS.
const NAME_DEFAULT_RPS = { dashboard: 1 };
const DEFAULT_RPS     = 20;
let RPS               = Math.max(1, Number(process.env.FLUXER_MAX_RPS) || DEFAULT_RPS);
let BURST             = RPS * 2;
function applyProcessRate(name) {
  const envKey = `FLUXER_MAX_RPS_${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const own = Number(process.env[envKey]);
  const rate = own > 0 ? own : (NAME_DEFAULT_RPS[name] ?? (Number(process.env.FLUXER_MAX_RPS) || DEFAULT_RPS));
  RPS = Math.max(0.5, rate);
  BURST = Math.max(2, Math.ceil(RPS * 2));
  tokens = Math.min(tokens, BURST);
}
const RAMP_RPS        = 1;
const RAMP_MS         = 2 * 60_000;
const BUSY_CHANNEL    = 50;
const GET_CACHE_MS    = 15_000;
const STATS_EVERY_MS  = 15 * 60_000;

// Read on each request: a self-hosted instance's hosts are only known once
// index.js has loaded its discovery document.
const API_HOSTS = { has: (h) => apiHosts().has(String(h).toLowerCase()) };

let label = `pid ${process.pid}`;
const inflight = new Map(); // AbortController -> route key, cancelled when its route is paused

export class FluxerPausedError extends Error {
  constructor(ms, key = null) {
    const secs = Math.ceil(ms / 1000);
    super(`Fluxer requests${key ? ` for ${key}` : ''} are paused for ${secs}s after a rate limit`);
    this.name = 'FluxerPausedError';
    this.status = this.statusCode = 429;
    this.retryAfter = secs;
    this.route = key;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── Connection failures ─────────────────────────────────────────────────────

// The request never got an answer: DNS, routing, a dropped socket, a timeout.
// Nothing Bloo sends or restarts can fix these. Any HTTP status means the
// other end answered, so it isn't one of these.
export function isNetworkError(err) {
  if (err?.status || err?.statusCode) return false;
  const text = `${err?.name ?? ''} ${err?.message ?? ''} ${err?.cause?.code ?? ''} ${err?.cause?.message ?? ''}`;
  return /fetch failed|WebSocket error|Connection aborted|TimeoutError|socket hang up|EAI_AGAIN|ENOTFOUND|ECONN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR/i.test(text);
}

// fetch() only says "fetch failed"; the real reason (EAI_AGAIN is a DNS lookup
// failing, ECONNREFUSED or ETIMEDOUT is the connection) is in err.cause.
export function describeNetworkError(err) {
  const message = err?.message ?? String(err);
  const cause = err?.cause;
  const detail = cause?.code ? [cause.code, cause.hostname].filter(Boolean).join(' ') : cause?.message;
  return detail && !message.includes(detail) ? `${message} (${detail})` : message;
}

// At most one line a minute however many requests fail during an outage.
let unreachableLoggedAt = 0;
function noteUnreachable(err, key) {
  if (!isNetworkError(err) || err?.name === 'AbortError') return;
  if (Date.now() - unreachableLoggedAt < 60_000) return;
  unreachableLoggedAt = Date.now();
  console.warn(`[FLUXER] ${label}: can't reach Fluxer: ${describeNetworkError(err)} on ${key}.`);
}

// "GET /guilds/:id/members/:id", for pauses, counting and log lines.
export function routeKey(method, path) {
  const p = String(path)
    .replace(/^https?:\/\/[^/]+/, '')
    .split('?')[0]
    .replace(/^\/v\d+(?=\/)/, '')
    .replace(/\/webhooks\/\d+\/[^/]+/, '/webhooks/:id/:token')
    // Every emoji is one route: counting each separately split the log and
    // made one burst of reaction removals look like several limited routes.
    .replace(/\/reactions\/[^/]+/, '/reactions/:emoji')
    .replace(/\/\d{5,}(?=\/|$)/g, '/:id');
  return `${String(method).toUpperCase()} ${p}`;
}

// ── Shared pause ────────────────────────────────────────────────────────────
// File shape: { global: <until ms>, routes: { "<key>": <until ms> } }

let pause = { global: 0, routes: {} };
let pauseReadAt = 0;
let lastPauseEnd = 0; // latest time anything is paused until, for the slow restart
const recentRoutePauses = []; // { key, at }, for escalation

function loadPause() {
  const now = Date.now();
  if (now - pauseReadAt < 1000) return;
  pauseReadAt = now;
  try {
    const f = JSON.parse(readFileSync(PAUSE_FILE, 'utf8'));
    if (Number(f.global ?? f.until) > pause.global) pause.global = Number(f.global ?? f.until);
    for (const [k, until] of Object.entries(f.routes ?? {})) {
      if (Number(until) > (pause.routes[k] ?? 0)) pause.routes[k] = Number(until);
    }
    lastPauseEnd = Math.max(lastPauseEnd, pause.global, ...Object.values(pause.routes));
  } catch { /* no pause file */ }
}

function savePause() {
  const now = Date.now();
  for (const [k, until] of Object.entries(pause.routes)) if (until <= now) delete pause.routes[k];
  try { writeFileSync(PAUSE_FILE, JSON.stringify({ ...pause, by: label, pid: process.pid })); } catch { /* still paused in this process */ }
}

// Time left before `key` may be asked again (0 = go ahead). No key: global only.
export function pauseRemainingMs(key = null) {
  loadPause();
  const until = Math.max(pause.global, key ? (pause.routes[key] ?? 0) : 0);
  return Math.max(0, until - Date.now());
}

// key null pauses every route. limit: { scope, bucket } from Fluxer's 429,
// when it said: scope 'global' pauses everything, any other scope only `key`.
export function notePause(ms, why, key = null, limit = {}) {
  const now = Date.now();
  const until = now + ms;
  loadPause();
  lastPauseEnd = Math.max(lastPauseEnd, until);
  const detail = [limit.scope && `scope ${limit.scope}`, limit.bucket && `bucket ${limit.bucket}`].filter(Boolean).join(', ');
  if (detail) why = `${why}, ${detail}`;
  if (limit.scope === 'global') key = null;

  // Without a scope, three limited routes in a row is taken as global.
  if (key && !limit.scope) {
    recentRoutePauses.push({ key, at: now });
    while (recentRoutePauses.length && now - recentRoutePauses[0].at > ESCALATE_WINDOW) recentRoutePauses.shift();
    const distinct = new Set(recentRoutePauses.map(p => p.key)).size;
    if (distinct >= ESCALATE_ROUTES) {
      why = `${why}; ${distinct} different routes limited within ${ESCALATE_WINDOW / 60_000} min without Fluxer saying which limit, treating it as server-wide`;
      key = null;
    }
  }

  if (key) {
    if (until <= (pause.routes[key] ?? 0) + 1000) return;
    pause.routes[key] = until;
  } else {
    if (until <= pause.global + 1000) return;
    pause.global = until;
  }
  savePause();
  console.warn(`[FLUXER] ${label}: rate limited (${why}). Pausing ${key ? key : 'every Fluxer request'} from this server for ${Math.round(ms / 1000)}s, until ${new Date(until).toISOString()}.`);
  for (const [ac, k] of inflight) if (!key || k === key) ac.abort(new FluxerPausedError(ms, key));
}

// ── Pacing ──────────────────────────────────────────────────────────────────

let tokens = BURST;
let refilledAt = Date.now();
let queue = Promise.resolve();

function takeToken() {
  const turn = queue.then(async () => {
    for (;;) {
      loadPause();
      const now = Date.now();
      const slow = now < lastPauseEnd + RAMP_MS;
      const rate = slow ? Math.min(RPS, RAMP_RPS) : RPS;
      tokens = Math.min(slow ? 1 : BURST, tokens + ((now - refilledAt) / 1000) * rate);
      refilledAt = now;
      if (tokens >= 1) { tokens -= 1; return; }
      await sleep(Math.ceil(((1 - tokens) / rate) * 1000));
    }
  });
  queue = turn.catch(() => {});
  return turn;
}

// ── Counting ────────────────────────────────────────────────────────────────

const counts = new Map();
const channelPosts = new Map(); // channel id -> messages sent this period
let sent = 0, refused = 0, limited = 0, cached = 0, statsTimer = null;

// Route counts say what's busy but not where, which left a one-off burst of
// 391 messages unexplained. This names the channel.
function noteChannelPost(method, path) {
  if (String(method).toUpperCase() !== 'POST') return;
  const id = String(path).match(/\/channels\/(\d+)\/messages(?:\?|$)/)?.[1];
  if (id) channelPosts.set(id, (channelPosts.get(id) ?? 0) + 1);
}

function tally(key, kind) {
  if (kind === 'sent') { sent++; counts.set(key, (counts.get(key) ?? 0) + 1); }
  else if (kind === 'refused') refused++;
  else if (kind === 'limited') limited++;
  else if (kind === 'cached') cached++;
}

function startStats() {
  if (statsTimer) return;
  statsTimer = setInterval(() => {
    if (!sent && !refused && !limited) return;
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([k, n]) => `${k} ×${n}`).join(', ');
    console.log(`[FLUXER] ${label}: ${sent} requests in the last ${STATS_EVERY_MS / 60_000} min `
      + `(${limited} rate limited, ${refused} held back by a pause, ${cached} answered from cache). Most: ${top || 'none'}`);
    const busiest = [...channelPosts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (busiest?.[1] >= BUSY_CHANNEL) console.log(`[FLUXER] ${label}: busiest channel ${busiest[0]} took ${busiest[1]} messages in the last ${STATS_EVERY_MS / 60_000} min.`);
    counts.clear(); channelPosts.clear(); sent = refused = limited = cached = 0;
  }, STATS_EVERY_MS);
  statsTimer.unref?.();
}

// ── Library requests (client.rest) ──────────────────────────────────────────

// The library's own bucket name is "GET /guilds/1234...", same idea as ours.
function keyFromLibraryRoute(route) {
  const [method, ...rest] = String(route).split(' ');
  return rest.length ? routeKey(method, rest.join(' ')) : null;
}

export function installRestGuard(client, name) {
  if (name) { label = name; applyProcessRate(name); }
  const rm = client?.rest?.requestManager;
  if (!rm || rm.__blooGuarded) return;
  rm.__blooGuarded = true;

  // On a 429 the library records the reset time here, then sleeps until it
  // before retrying. A long one pauses the route (or everything, for a
  // global 429) instead, and the pause cancels that sleep through the
  // signal passed below.
  const rl = rm.rateLimiter;
  // The library reads Fluxer's headers but keeps only the timing, so the
  // scope and bucket of the last denial are kept here, by route.
  const lastLimit = new Map(); // route key -> { scope, bucket, at }
  const limitFor = key => { const l = lastLimit.get(key); return l && Date.now() - l.at < 5000 ? l : {}; };
  if (rl?.updateFromHeaders) {
    const updateFromHeaders = rl.updateFromHeaders.bind(rl);
    rl.updateFromHeaders = (route, headers) => {
      const scope = headers?.get?.('x-ratelimit-scope');
      if (scope) {
        const key = keyFromLibraryRoute(route) ?? String(route);
        lastLimit.set(key, { scope, bucket: headers.get('x-ratelimit-bucket') ?? null, at: Date.now() });
        if (lastLimit.size > 200) lastLimit.delete(lastLimit.keys().next().value);
      }
      return updateFromHeaders(route, headers);
    };
  }
  if (rl?.setBucket) {
    const setBucket = rl.setBucket.bind(rl);
    rl.setBucket = (route, limit, remaining, resetAt) => {
      setBucket(route, limit, remaining, resetAt);
      const ms = resetAt - Date.now();
      if (remaining <= 0 && ms >= LONG_LIMIT_MS) {
        const key = keyFromLibraryRoute(route);
        notePause(ms, `429 on ${key ?? route}`, key, limitFor(key ?? String(route)));
      }
    };
  }
  if (rl?.setGlobalReset) {
    const setGlobalReset = rl.setGlobalReset.bind(rl);
    rl.setGlobalReset = (resetAt) => {
      setGlobalReset(resetAt);
      const ms = resetAt - Date.now();
      if (ms >= LONG_LIMIT_MS) notePause(ms, 'global 429');
    };
  }

  const request = rm.request.bind(rm);
  rm.request = async (method, route, options = {}) => {
    const key = routeKey(method, route);
    let wait = pauseRemainingMs(key);
    if (wait > 0) { tally(key, 'refused'); throw new FluxerPausedError(wait, key); }
    await takeToken();
    wait = pauseRemainingMs(key);
    if (wait > 0) { tally(key, 'refused'); throw new FluxerPausedError(wait, key); }

    const ac = new AbortController();
    const userSignal = options.signal;
    if (userSignal) {
      if (userSignal.aborted) ac.abort(userSignal.reason);
      else userSignal.addEventListener('abort', () => ac.abort(userSignal.reason), { once: true });
    }
    inflight.set(ac, key);
    tally(key, 'sent');
    noteChannelPost(method, route);
    try {
      return await request(method, route, { ...options, signal: ac.signal });
    } catch (err) {
      if (err?.name === 'RateLimitError' || err?.statusCode === 429) {
        tally(key, 'limited');
        const ms = Number(err.retryAfter) * 1000;
        const limit = err.global ? { ...limitFor(key), scope: 'global' } : limitFor(key);
        if (ms >= LONG_LIMIT_MS) notePause(ms, `429 on ${key}`, key, limit);
      }
      noteUnreachable(err, key);
      const left = pauseRemainingMs(key);
      if (left > 0 && ac.signal.aborted && !userSignal?.aborted) throw new FluxerPausedError(left, key);
      throw err;
    } finally {
      inflight.delete(ac);
    }
  };
  startStats();
}

// ── Our own fetch() calls ───────────────────────────────────────────────────

const getCache = new Map(); // `${auth}|${url}` -> { at, status, headers, body }
const CACHEABLE = /^\/(?:v\d+\/)?guilds\/\d+(?:\/(?:roles|channels))?$/;

function pausedResponse(ms, key) {
  const secs = Math.ceil(ms / 1000);
  return new Response(JSON.stringify({ code: 'BLOO_PAUSED', message: `Bloo paused ${key} after a rate limit`, retry_after: secs, global: false }), {
    status: 429,
    headers: { 'content-type': 'application/json', 'retry-after': String(secs) },
  });
}

async function readLimit(res) {
  let ms = Number(res.headers.get('retry-after')) * 1000 || 0;
  let scope = res.headers.get('x-ratelimit-scope') || null;
  if (res.headers.get('x-ratelimit-global') === 'true') scope = 'global';
  try {
    const body = await res.clone().json();
    if (!ms && Number(body?.retry_after) > 0) ms = Number(body.retry_after) * 1000;
    if (body?.global === true) scope = 'global';
  } catch { /* not JSON */ }
  return { ms, limit: { scope, bucket: res.headers.get('x-ratelimit-bucket') || null } };
}

export function installFetchGuard(name) {
  if (name) { label = name; applyProcessRate(name); }
  if (globalThis.fetch?.__blooGuarded) return;
  const realFetch = globalThis.fetch;

  const guarded = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    let parsed;
    try { parsed = new URL(url); } catch { return realFetch(input, init); }
    if (!API_HOSTS.has(parsed.host)) return realFetch(input, init);

    const method = String(init.method ?? input?.method ?? 'GET').toUpperCase();
    const key = routeKey(method, url);
    const auth = new Headers(init.headers ?? input?.headers ?? undefined).get('authorization') ?? '';

    // Any change can make a cached read stale, so a write clears them all.
    if (method !== 'GET') getCache.clear();
    const cacheKey = method === 'GET' && auth.startsWith('Bot ') && CACHEABLE.test(parsed.pathname) ? `${auth}|${url}` : null;
    if (cacheKey) {
      const hit = getCache.get(cacheKey);
      if (hit && Date.now() - hit.at < GET_CACHE_MS) {
        tally(key, 'cached');
        return new Response(hit.body.slice(0), { status: hit.status, headers: hit.headers });
      }
    }

    let wait = pauseRemainingMs(key);
    if (wait > 0) { tally(key, 'refused'); return pausedResponse(wait, key); }
    await takeToken();
    wait = pauseRemainingMs(key);
    if (wait > 0) { tally(key, 'refused'); return pausedResponse(wait, key); }

    tally(key, 'sent');
    noteChannelPost(method, parsed.pathname);
    const res = await realFetch(input, init).catch((err) => { noteUnreachable(err, key); throw err; });
    if (res.status === 429) {
      tally(key, 'limited');
      const { ms, limit } = await readLimit(res);
      if (ms >= LONG_LIMIT_MS) notePause(ms, `429 on ${key}`, key, limit);
    } else if (cacheKey && res.ok) {
      const body = await res.clone().arrayBuffer();
      getCache.set(cacheKey, { at: Date.now(), status: res.status, headers: [...res.headers.entries()], body });
      if (getCache.size > 500) getCache.delete(getCache.keys().next().value);
    }
    return res;
  };
  guarded.__blooGuarded = true;
  globalThis.fetch = guarded;
  startStats();
}
