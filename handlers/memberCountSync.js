import db from '../db.js';
import logger from '../utils/logger.js';
import * as resilience from './resilience.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS member_count_cache (
    guild_id     TEXT    PRIMARY KEY,
    member_count INTEGER NOT NULL DEFAULT 0,
    updated_at   INTEGER NOT NULL DEFAULT 0
  )
`);

const stmts = {
  upsert: db.prepare(`
    INSERT OR REPLACE INTO member_count_cache (guild_id, member_count, updated_at)
    VALUES (?, ?, unixepoch())
  `),
  get: db.prepare(`SELECT member_count FROM member_count_cache WHERE guild_id = ?`),
  fresh: db.prepare(`SELECT guild_id FROM member_count_cache WHERE updated_at > unixepoch() - ?`),
  bump: db.prepare(`UPDATE member_count_cache SET member_count = MAX(0, member_count + ?) WHERE guild_id = ?`),
};

// Joins and leaves adjust the saved count without asking Fluxer, so the
// full refresh below only has to run every few hours.
export function bumpMemberCount(guildId, delta) {
  try { stmts.bump.run(delta, guildId); } catch { /* table busy, next refresh fixes it */ }
}

// Same response carries the owner, so this sweep also keeps saved owners
// current for transfers made while the bot was offline.
let _saveOwner = null;
function saveOwner(guildId, ownerId) {
  try {
    _saveOwner ??= db.prepare(`INSERT OR REPLACE INTO staff_guild_owners (guild_id, user_id) VALUES (?, ?)`);
    _saveOwner.run(guildId, ownerId);
  } catch { /* staff_guild_owners not created yet */ }
}

export function getCachedMemberCount(guildId) {
  return stmts.get.get(guildId)?.member_count ?? 0;
}

export function updateMemberCount(guildId, count) {
  stmts.upsert.run(guildId, count);
}

// GuildManager extends Collection directly, it has no .cache sub-property
// (confirmed against the real @fluxerjs/core source), so `client.guilds
// ?.cache` was always undefined and both functions below always fell back
// to an empty Map, iterating zero guilds, always. Separately, the real
// Guild class has no `memberCount` field at all, the only way this
// library exposes a count is a raw REST fetch with `?with_counts=true`
// reading `approximate_member_count` off the JSON, same fix already
// applied to welcomeSystem.js/serverinfo.js elsewhere in this codebase.
// Both functions now share one real REST-backed refresh implementation
// instead of each having their own (differently) broken guild-iteration.
// Counts come from the gateway when the bot connects (each server's
// GUILD_CREATE carries member_count and owner_id) and from joins and leaves
// after that, so Fluxer is only asked in a slow trickle: servers the gateway
// gave no count for, then the oldest counts, to correct drift from missed
// events. Asking about every server at startup got this server's IP a
// 30 minute block from Fluxer on 2026-11-01.
const STALE_AFTER_S  = 24 * 3600;
const TRICKLE_MAX    = 10;
const TRICKLE_GAP_MS = 3000;

async function trickle(client, guildIds) {
  let synced = 0;
  for (const guildId of guildIds.slice(0, TRICKLE_MAX)) {
    try {
      const data = await client.rest.get(`/guilds/${guildId}?with_counts=true`);
      const count = data?.approximate_member_count ?? data?.member_count ?? 0;
      if (count) { stmts.upsert.run(guildId, count); synced++; }
      if (data?.owner_id) saveOwner(guildId, data.owner_id);
    } catch (err) {
      // Rate limited or paused: stop, the next tick picks up where this left off.
      if (err?.statusCode === 429) break;
    }
    await new Promise(r => setTimeout(r, TRICKLE_GAP_MS));
  }
  return synced;
}

export async function syncMemberCountsOnReady(client) {
  const guilds = client.guilds ?? new Map();
  let fromGateway = 0;
  const missing = [];
  for (const [guildId, guild] of guilds) {
    const count = guild?.memberCount;
    if (count > 0) { stmts.upsert.run(guildId, count); fromGateway++; }
    else if (!getCachedMemberCount(guildId)) missing.push(guildId);
    const ownerId = guild?.ownerId ?? guild?.owner_id;
    if (ownerId) saveOwner(guildId, ownerId);
  }
  logger.info(`[MEMBERCOUNT] ${fromGateway} count(s) from the gateway, ${missing.length} server(s) without one will be asked about slowly.`);
  if (missing.length) trickle(client, missing).catch(() => {});
}

function stalest(client) {
  const live = client.guilds ?? new Map();
  const fresh = new Set(stmts.fresh.all(STALE_AFTER_S).map(r => r.guild_id));
  return [...live.keys()].filter(id => !fresh.has(id));
}

let _ttlTimer = null;
export function startMemberCountTTL(client) {
  if (_ttlTimer) return;
  const TTL_MS = 30 * 60 * 1000;

  const refresh = () => trickle(client, stalest(client));

  _ttlTimer = setInterval(() => resilience.runLight('memberCountSync.ttlRefresh', refresh), TTL_MS);
  _ttlTimer.unref?.();
  logger.info(`[MEMBERCOUNT] Drift check started (every 30m, at most ${TRICKLE_MAX} counts older than ${STALE_AFTER_S / 3600}h).`);
}
