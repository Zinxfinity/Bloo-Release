// ─── Which Fluxer instance Bloo talks to ─────────────────────────────────────
// FLUXER_INSTANCE unset: Fluxer's own servers, with exactly the addresses
// Bloo has always used.
//
// FLUXER_INSTANCE=https://chat.example.com: a self-hosted Fluxer. The bot
// reads that instance's public discovery document (/.well-known/fluxer) at
// startup and takes every address from it: API, media, invites, web app.
// The bot's token has to come from that instance; tokens don't carry over.
//
// The document is saved next to the database (instance.json), so a restart
// still works while the instance is briefly unreachable, and the dashboard
// and scripts, which don't fetch it themselves, read the same addresses.
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, join, isAbsolute } from 'path';
import { fileURLToPath } from 'url';
import { DEFAULT_INSTANCE_ENDPOINTS, instanceDiscoveryUrl, normalizeApiOrigin, parseInstanceDiscovery } from '@fluxerjs/core';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DB_PATH
  ? dirname(isAbsolute(process.env.DB_PATH) ? process.env.DB_PATH : join(ROOT, process.env.DB_PATH))
  : join(ROOT, 'data');
const CACHE_FILE = join(DATA_DIR, 'instance.json');

// Set by instanceHost.mjs on a copy it runs for another instance (route 2).
// Such a copy skips everything that belongs to the hosted Bloo itself: its
// heartbeat and rate-limit files (the live watchdog reads them), its status
// page jobs, FluxerList, votes and contributor roles.
export const isHostedCopy = () => !!process.env.BLOO_HOSTED_INSTANCE_SLUG;

// Where uploads (card and welcome backgrounds) live: Bloo's own data/ folder
// as always, or a hosted copy's own folder next to its database.
export const uploadsRoot = () => (isHostedCopy() ? DATA_DIR : join(ROOT, 'data'));

// Blank means Fluxer's own servers.
export const INSTANCE_ORIGIN = (process.env.FLUXER_INSTANCE ?? '').trim().replace(/\/+$/, '');
export const isCustomInstance = () => INSTANCE_ORIGIN !== '';

// What Bloo used before instances were configurable. Message links went to
// fluxer.app, so that stays. The web app is fluxer.com, which is what
// Fluxer's own discovery (api.fluxer.app/.well-known/fluxer) lists; the
// library's default is still the older web.fluxer.app. It's where sign-in,
// b!botinvite and the dashboard's Add bot links open.
const HOSTED = Object.freeze({ ...DEFAULT_INSTANCE_ENDPOINTS, links: 'https://fluxer.app', webapp: 'https://fluxer.com' });

let endpoints = HOSTED;
let discovery = null;

function useDiscovery(doc) {
  discovery = doc;
  const e = doc.endpoints ?? {};
  endpoints = Object.freeze({ ...e, links: e.webapp ?? e.marketing });
}

// Other processes (dashboard, scripts) pick up what the bot last saved.
if (isCustomInstance()) {
  try {
    const saved = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    if (saved.origin === INSTANCE_ORIGIN) useDiscovery(parseInstanceDiscovery(saved.discovery));
  } catch { /* not fetched yet; the bot does that at startup */ }
}

// The bot calls this once, before it creates its client. Returns the
// discovery document to hand to the client, or null for Fluxer's own servers.
export async function loadInstance() {
  if (!isCustomInstance()) return null;
  try {
    const res = await fetch(instanceDiscoveryUrl(INSTANCE_ORIGIN), { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    useDiscovery(parseInstanceDiscovery(await res.json()));
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(CACHE_FILE, JSON.stringify({ origin: INSTANCE_ORIGIN, fetched_at: Date.now(), discovery }, null, 2));
    } catch { /* the cache is a convenience */ }
  } catch (err) {
    if (!discovery) {
      throw new Error(`Couldn't read ${instanceDiscoveryUrl(INSTANCE_ORIGIN)} (${err.message}). Check FLUXER_INSTANCE is your instance's address, like https://chat.example.com, and that it's reachable.`);
    }
    console.warn(`[INSTANCE] Couldn't refresh ${INSTANCE_ORIGIN} (${err.message}), using the copy saved earlier.`);
  }
  return discovery;
}

// ─── Addresses ───────────────────────────────────────────────────────────────
const trim = (u) => String(u ?? '').replace(/\/+$/, '');

// REST base with the version, e.g. https://api.fluxer.app/v1. FLUXER_API is
// the older override, only used when no instance is set.
export function apiBase() {
  const api = !isCustomInstance() && process.env.FLUXER_API ? process.env.FLUXER_API : endpoints.api_public;
  return `${normalizeApiOrigin(api)}/v1`;
}

// For Bloo's own fetch() calls. On Fluxer itself this is exactly the address
// they always used (no /v1, FLUXER_API if set), so nothing live changes; a
// self-hosted instance gets its discovered API with the version.
export function restBase() {
  if (isCustomInstance()) return apiBase();
  return trim(process.env.FLUXER_API || 'https://api.fluxer.app');
}

// Dashboard sign-in, on the instance's web app (fluxer.com on Fluxer
// itself). It used to be the canary web app, where most people aren't
// signed in, so they landed on Fluxer's login screen instead of the
// approve page.
export const oauthAuthorizeUrl = () => `${webAppBase()}/oauth2/authorize`;
export const oauthTokenUrl = () => `${restBase()}/oauth2/token`;

// Where avatars, server icons and banners are served from.
export const mediaBase = () => trim(endpoints.media);

// Links people click: message jump links, the web app.
export const webBase = () => trim(endpoints.links);
export const messageLink = (guildId, channelId, messageId) =>
  `${webBase()}/channels/${guildId}/${channelId}${messageId ? `/${messageId}` : ''}`;

// The web app, used for the bot invite page.
export const webAppBase = () => trim(endpoints.webapp);

// Short invite links, e.g. https://fluxer.gg
export const inviteBase = () => trim(endpoints.invite);

export const avatarUrl = (userId, hash, ext = 'png', size = 128) =>
  hash ? `${mediaBase()}/avatars/${userId}/${hash}.${ext}?size=${size}` : null;
export const guildIconUrl = (guildId, hash, ext = 'png') =>
  hash ? `${mediaBase()}/icons/${guildId}/${hash}.${ext}` : null;

const host = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return null; } };

// Hosts that are Fluxer's API, for request pacing and webhook checks.
// Fluxer's own servers keep the list Bloo has always paced.
export function apiHosts() {
  const hosts = isCustomInstance()
    ? new Set([host(endpoints.api_public), host(endpoints.api), host(endpoints.api_client)])
    : new Set(['api.fluxer.app', process.env.FLUXER_API ? host(process.env.FLUXER_API) : null]);
  hosts.delete(null);
  return hosts;
}

// Hosts a Fluxer webhook URL can be on, for checking pasted webhook links.
export function webhookHosts() {
  const hosts = new Set([...apiHosts(), host(endpoints.webapp), host(endpoints.links)]);
  if (!isCustomInstance()) hosts.add('fluxer.app');
  hosts.delete(null);
  return hosts;
}

// Hosts Fluxer serves user content from, for the link scanner's allow list.
export function mediaHosts() {
  const hosts = new Set([host(endpoints.media), host(endpoints.static_cdn)]);
  if (!isCustomInstance()) { hosts.add('fluxerusercontent.com'); hosts.add('fluxerstatic.com'); }
  hosts.delete(null);
  return hosts;
}

// Invite hosts, for automod's invite filter. fluxer.gg always counts: it's
// still an invite to another server, whichever instance this is.
export function inviteHosts() {
  const hosts = new Set([host(endpoints.invite), 'fluxer.gg']);
  hosts.delete(null);
  return hosts;
}

export const instanceSummary = () => ({
  origin: INSTANCE_ORIGIN || 'Fluxer (default)',
  api: apiBase(),
  media: mediaBase(),
  web: webBase(),
  invite: inviteBase(),
  selfHosted: discovery?.features?.self_hosted ?? false,
});
