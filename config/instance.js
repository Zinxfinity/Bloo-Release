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

// Fluxer's own servers. Everything is on fluxer.com, as Fluxer's discovery
// (fluxer.com/.well-known/fluxer) lists it: the API at fluxer.com/api, the
// web app, sign-in, b!botinvite, the dashboard's Add bot links and message
// links. The fluxer.app addresses (api., web., cdn.) stop working on
// 1 November 2027.
const HOSTED = Object.freeze({ ...DEFAULT_INSTANCE_ENDPOINTS, links: 'https://fluxer.com', webapp: 'https://fluxer.com' });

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

// The old API host. Only listed so a FLUXER_API still pointing at it keeps
// being paced until the line is removed; Bloo itself no longer calls it.
const OLD_API = 'https://api.fluxer.app';

// REST base with the version, e.g. https://fluxer.com/api/v1. FLUXER_API is
// the older override, only used when no instance is set.
export function apiBase() {
  const api = !isCustomInstance() && process.env.FLUXER_API ? process.env.FLUXER_API : endpoints.api_public;
  return `${normalizeApiOrigin(api)}/v1`;
}

// For Bloo's own fetch() calls: https://fluxer.com/api on Fluxer itself (no
// /v1, which Fluxer doesn't need; FLUXER_API if set), and a self-hosted
// instance's discovered API with the version.
export function restBase() {
  if (isCustomInstance()) return apiBase();
  return trim(process.env.FLUXER_API || endpoints.api_public);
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

// Where Fluxer's API lives, as { host, path } pairs. The path matters
// because fluxer.com also serves the web app: only fluxer.com/api/... is the
// API. Built once per process (FLUXER_INSTANCE and FLUXER_API don't change
// while it runs, and a custom instance's addresses are loaded at startup).
let _apiRoots = null;
function apiRoots() {
  if (_apiRoots && (!isCustomInstance() || discovery)) return _apiRoots;
  const urls = isCustomInstance()
    ? [endpoints.api_public, endpoints.api, endpoints.api_client]
    : [endpoints.api_public, OLD_API, process.env.FLUXER_API];
  const roots = new Map();
  for (const u of urls) {
    try {
      const p = new URL(normalizeApiOrigin(u));
      roots.set(`${p.host.toLowerCase()}${trim(p.pathname)}`, { host: p.host.toLowerCase(), path: trim(p.pathname) });
    } catch { /* blank or not a URL */ }
  }
  return (_apiRoots = [...roots.values()]);
}

// True when a URL is a call to Fluxer's API, for request pacing.
export function isApiUrl(u) {
  let p;
  try { p = u instanceof URL ? u : new URL(u); } catch { return false; }
  const h = p.host.toLowerCase();
  return apiRoots().some(r => r.host === h && (r.path === '' || p.pathname === r.path || p.pathname.startsWith(`${r.path}/`)));
}

// Hosts that serve Fluxer's API (some of them also serve other things;
// isApiUrl is the exact check).
export function apiHosts() {
  return new Set(apiRoots().map(r => r.host));
}

// Hosts a Fluxer webhook URL can be on, for checking pasted webhook links.
// The webhook's path is checked separately.
export function webhookHosts() {
  const hosts = new Set([...apiHosts(), host(endpoints.webapp), host(endpoints.links)]);
  if (!isCustomInstance()) { hosts.add('fluxer.app'); hosts.add('fluxer.com'); }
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
