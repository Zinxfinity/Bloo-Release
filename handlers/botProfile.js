// ============================================================
//  handlers/botProfile.js
//
//  Bloo's own profile in one server: nickname, avatar, banner, bio and accent
//  colour. Administrator or higher can change it, with b!botprofile or the
//  dashboard's Bot Profile page. Fluxer stores the images; only the settings
//  and a record of who changed what are kept here, so an impersonation report
//  can be checked.
//
//  Confirmed against Fluxer on the dev bot (2026-11-04):
//  PATCH /guilds/{id}/members/@me takes all five, and only affects that server.
//
//  `patch` is passed in because the bot and the dashboard reach Fluxer
//  differently: an async function that sends the body and returns the member.
// ============================================================

import db from '../db.js';
import { CardError, fetchImage, processImage, LIMITS } from './cardBackgrounds.js';
import { isGuildBlocked } from './guildBlacklist.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS bot_profiles (
    guild_id     TEXT PRIMARY KEY,
    nick         TEXT,
    avatar       TEXT,
    banner       TEXT,
    bio          TEXT,
    accent_color INTEGER,
    updated_by   TEXT,
    updated_at   INTEGER
  );
  CREATE TABLE IF NOT EXISTS bot_profile_changes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    via        TEXT NOT NULL,
    changes    TEXT NOT NULL,
    changed_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bot_profile_changes ON bot_profile_changes (guild_id, changed_at);
`);

export class ProfileError extends Error {}

export const PROFILE_LIMITS = { nick: 32, bio: 300 };
export const COOLDOWN_MS = 30_000;
const SHAPES = {
  avatar: { outW: 512, outH: 512, minWidth: 128, minHeight: 128 },
  banner: { outW: 1500, outH: 500, minWidth: 600, minHeight: 200 },
};

const EMPTY = { nick: null, avatar: null, banner: null, bio: null, accent_color: null, updated_by: null, updated_at: null };
const CLEAR_ALL = { nick: null, avatar: null, banner: null, bio: null, accent_color: null };

const q = {
  get: db.prepare('SELECT * FROM bot_profiles WHERE guild_id = ?'),
  save: db.prepare(`
    INSERT INTO bot_profiles (guild_id, nick, avatar, banner, bio, accent_color, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET nick = excluded.nick, avatar = excluded.avatar, banner = excluded.banner,
      bio = excluded.bio, accent_color = excluded.accent_color, updated_by = excluded.updated_by, updated_at = excluded.updated_at
  `),
  remove: db.prepare('DELETE FROM bot_profiles WHERE guild_id = ?'),
  log: db.prepare('INSERT INTO bot_profile_changes (guild_id, changed_by, via, changes, changed_at) VALUES (?, ?, ?, ?, ?)'),
  history: db.prepare('SELECT changed_by, via, changes, changed_at FROM bot_profile_changes WHERE guild_id = ? ORDER BY id DESC LIMIT ?'),
  lastChange: db.prepare('SELECT MAX(changed_at) AS at FROM bot_profile_changes WHERE guild_id = ?'),
};

export const getBotProfile = guildId => q.get.get(guildId) ?? { guild_id: guildId, ...EMPTY };
export const getProfileHistory = (guildId, limit = 20) => q.history.all(guildId, limit);
export const hasCustomProfile = guildId => !!q.get.get(guildId);

// Turns "#4ade80" into the number Fluxer stores, or throws.
export function parseAccent(value) {
  const hex = String(value ?? '').trim().replace(/^#/, '');
  if (!/^[0-9a-f]{6}$/i.test(hex)) throw new ProfileError('Use a hex colour like #4ade80.');
  return parseInt(hex, 16);
}
export const accentToHex = n => (n == null ? null : `#${Number(n).toString(16).padStart(6, '0')}`);

// A Buffer from the dashboard, or { url, size } for a command's attachment.
// Returns what Fluxer takes. GIFs become a still image of their first frame.
export async function prepareImage(kind, source) {
  const shape = SHAPES[kind];
  if (!shape) throw new ProfileError('Only an avatar or a banner can have an image.');
  try {
    let raw = source;
    if (!Buffer.isBuffer(source)) {
      if (!source?.url) throw new ProfileError('Attach an image to your message.');
      if (source.size && source.size > LIMITS.maxBytes) throw new ProfileError(`That image is over ${LIMITS.maxBytes / 1024 / 1024} MB.`);
      raw = await fetchImage(source.url);
    } else if (source.length > LIMITS.maxBytes) {
      throw new ProfileError(`That image is over ${LIMITS.maxBytes / 1024 / 1024} MB.`);
    }
    const jpeg = await processImage(raw, shape);
    return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  } catch (err) {
    if (err instanceof CardError) throw new ProfileError(err.message);
    throw err;
  }
}

function checkText(changes) {
  const clean = { ...changes };
  for (const [field, max] of Object.entries(PROFILE_LIMITS)) {
    if (!(field in clean) || clean[field] === null) continue;
    const text = String(clean[field]).trim();
    if (!text) { clean[field] = null; continue; }
    if (text.length > max) throw new ProfileError(`The ${field === 'nick' ? 'nickname' : 'bio'} can be up to ${max} characters.`);
    clean[field] = text;
  }
  return clean;
}

// What goes in the change record: real text, but not image data.
const describe = (changes, member) => Object.fromEntries(Object.entries(changes).map(([k, v]) => {
  if (k === 'avatar' || k === 'banner') return [k, v === null ? null : (member?.[k] ?? 'set')];
  return [k, v];
}));

// Changes the given fields. Anything not mentioned stays as it is, and null clears.
export async function updateBotProfile(patch, guildId, rawChanges, by, via) {
  if (isGuildBlocked(guildId)) throw new ProfileError('Bloo is disabled in this server.');
  const changes = checkText(rawChanges);
  if (!Object.keys(changes).length) throw new ProfileError('There\'s nothing to change.');

  const waitMs = (q.lastChange.get(guildId)?.at ?? 0) + COOLDOWN_MS - Date.now();
  if (waitMs > 0) throw new ProfileError(`Please wait ${Math.ceil(waitMs / 1000)} seconds before changing the profile again.`);

  let member;
  try {
    member = await patch(changes);
  } catch (err) {
    throw new ProfileError(`Fluxer didn't accept that change: ${err.message}`);
  }

  const next = { ...getBotProfile(guildId) };
  for (const key of Object.keys(CLEAR_ALL)) {
    if (!(key in changes)) continue;
    next[key] = (key === 'avatar' || key === 'banner') ? (changes[key] === null ? null : (member?.[key] ?? 'set')) : changes[key];
  }
  const now = Date.now();
  if (Object.keys(CLEAR_ALL).every(k => next[k] === null)) q.remove.run(guildId);
  else q.save.run(guildId, next.nick, next.avatar, next.banner, next.bio, next.accent_color, by, now);
  q.log.run(guildId, by, via, JSON.stringify(describe(changes, member)), now);
  return getBotProfile(guildId);
}

// Back to the normal Bloo. `force` is for a blacklisting, which must always go
// through, even straight after a change.
export async function resetBotProfile(patch, guildId, by, via, { force = false } = {}) {
  if (!force) {
    if (isGuildBlocked(guildId)) throw new ProfileError('Bloo is disabled in this server.');
    const waitMs = (q.lastChange.get(guildId)?.at ?? 0) + COOLDOWN_MS - Date.now();
    if (waitMs > 0) throw new ProfileError(`Please wait ${Math.ceil(waitMs / 1000)} seconds before changing the profile again.`);
  }
  try {
    await patch(CLEAR_ALL);
  } catch (err) {
    throw new ProfileError(`Fluxer didn't accept that change: ${err.message}`);
  }
  q.remove.run(guildId);
  q.log.run(guildId, by, via, JSON.stringify({ reset: true }), Date.now());
}

// The bot's own way of sending the change.
export const botPatcher = (client, guildId) => body => client.rest.patch(`/guilds/${guildId}/members/@me`, { body });
