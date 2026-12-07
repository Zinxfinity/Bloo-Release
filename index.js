import 'dotenv/config';
import './config/envClean.js';
import { Client } from '@fluxerjs/core';
import logger from './utils/logger.js';
import { loadCommands } from './handlers/commandLoader.js';
import { loadEvents } from './handlers/eventHandler.js';
import { postShutdownAlert } from './handlers/startupAlert.js';
import { reportError } from './handlers/errorReporter.js';
import { siteHost } from './config/site.js';
import { writeFileSync, rmSync } from 'fs';
import { installFetchGuard, installRestGuard, describeNetworkError } from './utils/fluxerGuard.js';
import { loadInstance, apiBase, INSTANCE_ORIGIN, isHostedCopy } from './config/instance.js';

// Paces our own fetch() calls to Fluxer and pauses them after a long 429.
// The library's requests are covered once the client exists, below.
installFetchGuard('bot');

const RATELIMIT_FILE = '/tmp/bloo-ratelimit.json'; // read by systemd/watchdog-check.mjs

// ─── Validate critical env vars ───────────────────────────────────────────────
if (!process.env.FLUXER_BOT_TOKEN) {
  logger.error('FLUXER_BOT_TOKEN is not set. Exiting.');
  process.exit(1);
}

// ─── Which Fluxer instance ────────────────────────────────────────────────────
// FLUXER_INSTANCE unset means Fluxer's own servers, as always. Set, its
// discovery document says where everything is (config/instance.js).
let instanceDoc = null;
try {
  instanceDoc = await loadInstance();
} catch (err) {
  logger.error(`[INSTANCE] ${err.message}`);
  process.exit(1);
}
if (instanceDoc) logger.info(`[INSTANCE] Using ${INSTANCE_ORIGIN} (API ${apiBase()})`);

// ─── Create client ────────────────────────────────────────────────────────────
export const client = new Client({
  // Only for a self-hosted instance. Left out, the library uses Fluxer's own
  // servers exactly as before.
  ...(instanceDoc ? { instance: instanceDoc } : {}),
  intents: 0,
  suppressIntentWarning: true,
  // Delays Ready until every guild from the READY payload has actually
  // streamed in via its own GUILD_CREATE (queuing other dispatches until
  // then), instead of firing Ready immediately and letting GUILD_CREATE for
  // already-known guilds arrive afterward. Without this, client.isReady()
  // is already true by the time those fire, so events/guild/guildCreate.js's
  // "is this a genuine new join" check can't tell hydration apart from a
  // real join at all, the exact bug behind the "Joined guild: undefined"
  // startup log spam.
  waitForGuilds: true,
  presence: {
    status: 'online',
    activities: [{ name: siteHost(), type: 3 }],
    custom_status: { text: 'Try b!help' },
  },
  // guilds and channels are unbounded on purpose. The library drops events
  // (member joins, member updates) for any server it has pushed out of the
  // guild cache, so a 200 cap silently broke the captcha, welcome messages
  // and auto-role in every server past the 200th.
  cache: {
    guilds:   Infinity,
    users:    10_000,
    channels: Infinity,
    messages: 50,
  },
  gatewayDebug:        false,
  gatewayDeferHandlers: true,
  // Events nothing in Bloo listens to, so Fluxer doesn't send them at all.
  // Set GATEWAY_IGNORED_EVENTS= (empty) to receive everything again.
  // VOICE_STATE_UPDATE is received: voice logging (b!modlog enable voice,
  // events/guild/voiceStateUpdate.js) needs it. Don't add it back here.
  ignoredEvents: (process.env.GATEWAY_IGNORED_EVENTS
    ?? 'TYPING_START,PRESENCE_UPDATE,PRESENCE_UPDATE_BULK,VOICE_SERVER_UPDATE,CHANNEL_PINS_UPDATE')
    .split(',').map(e => e.trim()).filter(Boolean),
});

installRestGuard(client, 'bot');

// ─── Command registry ─────────────────────────────────────────────────────────
client.commands = new Map();

// ─── Reconnect loop with exponential backoff ──────────────────────────────────
const MAX_ATTEMPTS   = parseInt(process.env.WS_MAX_ATTEMPTS  ?? '3', 10);
const BASE_DELAY_MS  = parseInt(process.env.WS_BASE_DELAY_MS ?? '2000', 10);
// login() only resolves once GET /gateway/bot answers. The REST client gives
// that call 15s per try, retries it, and sleeps through any 429 retry_after
// without logging, so a 10s race here failed every attempt whenever Fluxer
// was slow or rate limiting, and each systemd restart hit the API again.
// Older .env files set 10000, so anything under 60s is raised to 60s.
const LOGIN_TIMEOUT  = Math.max(60_000, parseInt(process.env.WS_LOGIN_TIMEOUT ?? '90000', 10) || 90_000);
const MAX_DELAY_MS   = 30_000;

// Asks /gateway/bot ourselves before login. A 429 here can carry a retry-after
// of close to an hour, which the library would sleep through silently inside
// login(); exiting instead let systemd restart us every ~45s and keep hitting
// the API. So log the wait and sleep in-process until the limit is over.
async function waitOutGatewayRateLimit() {
  for (;;) {
    let res;
    try {
      res = await fetch(`${apiBase()}/gateway/bot`, {
        headers: { Authorization: `Bot ${process.env.FLUXER_BOT_TOKEN}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      logger.warn(`[WS] Gateway pre-check failed (${describeNetworkError(err)}), trying login anyway`);
      return;
    }
    if (res.status !== 429) return;
    const secs = Number(res.headers.get('retry-after')) || 60;
    const until = new Date(Date.now() + secs * 1000).toISOString();
    logger.warn(`[WS] Fluxer is rate limiting this token for ${secs}s, waiting until ${until} before logging in`);
    // Tells the watchdog not to count this wait as a stuck startup.
    // Not on a hosted copy: the file is the live bot's, for its watchdog.
    if (!isHostedCopy()) try { writeFileSync(RATELIMIT_FILE, JSON.stringify({ pid: process.pid, until: Date.now() + (secs + 2) * 1000 })); } catch {}
    await new Promise(r => setTimeout(r, (secs + 2) * 1000));
    if (!isHostedCopy()) try { rmSync(RATELIMIT_FILE, { force: true }); } catch {}
  }
}

async function connect() {
  let attempt = 0;
  await waitOutGatewayRateLimit();

  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    logger.info(`[WS] Connection attempt ${attempt}/${MAX_ATTEMPTS}`);

    try {
      await Promise.race([
        client.login(process.env.FLUXER_BOT_TOKEN),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(`Login timeout after ${LOGIN_TIMEOUT / 1000}s waiting for Fluxer's /gateway/bot (API slow, down or rate limiting this token)`)), LOGIN_TIMEOUT)
        ),
      ]);

      logger.info('[WS] Connected successfully');
      return; // success, exit loop
    } catch (err) {
      const msg  = err.message ?? '';
      const code = err.code ?? err.statusCode ?? 0;

      // Auth errors, no point retrying
      const isAuthError = code === 401
        || code === 4004
        || code === 4014
        || msg.includes('401')
        || msg.toLowerCase().includes('invalid token');

      if (isAuthError) {
        logger.error('[WS] Authentication failed, check FLUXER_BOT_TOKEN. Exiting.');
        process.exit(1);
      }

      logger.warn(`[WS] Attempt ${attempt} failed: ${msg}`);

      if (attempt >= MAX_ATTEMPTS) {
        logger.error('[WS] All connection attempts exhausted. Exiting (systemctl will restart).');
        process.exit(1);
      }

      // Promise.race doesn't cancel the loser: on a timeout, client.login()
      // from this attempt is still running in the background, so the client
      // is left in a "logging in" state. Without resetting it here, the next
      // attempt's client.login() fails immediately with "Client is already
      // logged in. Call destroy() first.", not a real retry of the network
      // condition at all, guaranteeing every attempt after a timeout burns
      // itself on stale state instead of getting a genuine second chance.
      try {
        await client.destroy();
      } catch (destroyErr) {
        logger.warn(`[WS] destroy() before retry failed: ${destroyErr.message}`);
      }

      const delay = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS);
      logger.info(`[WS] Retrying in ${delay}ms…`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
}

// ─── Unhandled rejection safety net ──────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  logger.error('[PROCESS] Unhandled rejection:', reason);
  reportError('Process', { title: 'Unhandled rejection', error: reason instanceof Error ? reason : new Error(String(reason)) });
});

process.on('uncaughtException', (err) => {
  logger.error('[PROCESS] Uncaught exception:', err);
  reportError('Process', { title: 'Uncaught exception', error: err });
});

// ─── Graceful shutdown ────────────────────────────────────────────────────────
// Covers `systemctl stop bloo` and `systemctl restart bloo` (both send SIGTERM
// first), plus Ctrl+C during a manual run. Not reached on a hard crash, those
// exit before a handler ever runs, and the next boot's restart detection in
// startupAlert.js covers that case instead.
let _shuttingDown = false;
async function shutdown(signal) {
  if (_shuttingDown) return;
  _shuttingDown = true;
  logger.info(`[PROCESS] Received ${signal}, shutting down.`);
  try {
    await postShutdownAlert(client);
  } catch (err) {
    logger.warn('[PROCESS] Shutdown alert failed:', err.message);
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT',  () => shutdown('SIGINT'));

// ─── Boot ─────────────────────────────────────────────────────────────────────
(async () => {
  // Import db to ensure WAL + schema runs before any handler needs it
  await import('./db.js');

  await loadCommands(client);
  await loadEvents(client);
  await connect();
})();
