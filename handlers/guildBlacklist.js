// ============================================================
//  handlers/guildBlacklist.js
//
//  Servers Bloo refuses to work in, and owners whose servers it refuses to
//  work in. Set by a Bot Owner with b!blacklist. Blacklisting a server records
//  its owner too, so their other servers stop as well and a new one can't
//  dodge it.
//
//  Nothing is deleted: events and background jobs just skip the server, so
//  lifting a blacklist puts everything back as it was.
//
//  Enforced in three places: handlers/eventHandler.js (every gateway event),
//  the background jobs that act on a server, and dashboard/server.js. The
//  dashboard process reads the same tables.
// ============================================================

import db from '../db.js';
import { Embed } from '../config/embeds.js';
import { isBotOwner } from '../config/dashAccess.js';
import { getPrefix } from './guildSettings.js';
import { resolveAlias } from './aliasSystem.js';

const COMMUNITY_URL = 'https://fluxerlist.com/servers/bloo-community';

db.exec(`
  CREATE TABLE IF NOT EXISTS blacklist_guilds (
    guild_id TEXT PRIMARY KEY,
    owner_id TEXT,
    reason   TEXT NOT NULL,
    set_by   TEXT NOT NULL,
    set_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS blacklist_owners (
    user_id  TEXT PRIMARY KEY,
    reason   TEXT NOT NULL,
    set_by   TEXT NOT NULL,
    set_at   INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS staff_guild_owners (
    guild_id TEXT PRIMARY KEY,
    user_id  TEXT NOT NULL
  );
`);

const q = {
  guild: db.prepare('SELECT reason FROM blacklist_guilds WHERE guild_id = ?'),
  ownerOf: db.prepare(`
    SELECT b.reason FROM blacklist_owners b
    JOIN staff_guild_owners o ON o.user_id = b.user_id
    WHERE o.guild_id = ?
  `),
  addGuild: db.prepare(`
    INSERT OR REPLACE INTO blacklist_guilds (guild_id, owner_id, reason, set_by, set_at) VALUES (?, ?, ?, ?, ?)
  `),
  addOwner: db.prepare(`
    INSERT OR REPLACE INTO blacklist_owners (user_id, reason, set_by, set_at) VALUES (?, ?, ?, ?)
  `),
  entry: db.prepare('SELECT * FROM blacklist_guilds WHERE guild_id = ?'),
  delGuild: db.prepare('DELETE FROM blacklist_guilds WHERE guild_id = ?'),
  delOwner: db.prepare('DELETE FROM blacklist_owners WHERE user_id = ?'),
  delOwnerGuilds: db.prepare('DELETE FROM blacklist_guilds WHERE owner_id = ?'),
  listGuilds: db.prepare('SELECT * FROM blacklist_guilds ORDER BY set_at DESC'),
  owned: db.prepare('SELECT guild_id FROM staff_guild_owners WHERE user_id = ?'),
  ownerRow: db.prepare('SELECT user_id FROM staff_guild_owners WHERE guild_id = ?'),
};

// The reason if Bloo must not work in this server, otherwise null.
export function blacklistReason(guildId) {
  if (!guildId) return null;
  return q.guild.get(guildId)?.reason ?? q.ownerOf.get(guildId)?.reason ?? null;
}

export const isGuildBlocked = guildId => blacklistReason(guildId) !== null;

export const knownOwnerOf = guildId => q.ownerRow.get(guildId)?.user_id ?? null;
export const serversOwnedBy = userId => q.owned.all(userId).map(r => r.guild_id);
export const listBlacklist = () => q.listGuilds.all();
export const getBlacklistEntry = guildId => q.entry.get(guildId) ?? null;

export function addToBlacklist(guildId, ownerId, reason, setBy) {
  const now = Date.now();
  db.transaction(() => {
    q.addGuild.run(guildId, ownerId ?? null, reason, setBy, now);
    if (ownerId) q.addOwner.run(ownerId, reason, setBy, now);
  })();
}

// Lifts the server and its owner, so everything that owner runs comes back
// together. Returns false if the server wasn't listed.
export function removeFromBlacklist(guildId) {
  const entry = getBlacklistEntry(guildId);
  if (!entry) return false;
  db.transaction(() => {
    q.delGuild.run(guildId);
    if (entry.owner_id) {
      q.delOwner.run(entry.owner_id);
      q.delOwnerGuilds.run(entry.owner_id);
    }
  })();
  return true;
}

// ─── Gateway events ───────────────────────────────────────────────────────────
// Message, member, reaction and channel events all say which server they
// belong to somewhere. A guild's own events (join, leave, update) don't match
// here on purpose, so ownership and leave records stay correct.
function eventGuildId(client, args) {
  for (const a of args) {
    if (!a || typeof a !== 'object') continue;
    const id = a.guildId ?? a.guild_id ?? a.guild?.id;
    if (id) return id;
    const channelId = a.channelId ?? a.channel_id;
    const viaChannel = channelId ? client.channels?.cache?.get?.(channelId)?.guildId : null;
    if (viaChannel) return viaChannel;
  }
  return null;
}

export function blacklistReasonForEvent(client, args) {
  return blacklistReason(eventGuildId(client, args));
}

// ─── Telling people why ───────────────────────────────────────────────────────
// A message in a blacklisted server. Only a real Bloo command gets an answer,
// at most once a minute per person, so spamming commands can't run up requests.
// Bot Owners' commands still run, otherwise b!blacklist remove couldn't be used
// from the server itself.
const lastNotice = new Map();
const NOTICE_EVERY_MS = 60_000;

export async function answerBlockedMessage(client, message, reason) {
  const content = message.content;
  if (!content || message.author?.bot) return;
  const prefix = getPrefix(message.guildId);
  if (!content.startsWith(prefix)) return;
  const word = content.slice(prefix.length).trim().split(/\s+/, 1)[0]?.toLowerCase();
  if (!word) return;
  if (!client.commands?.get(word) && !resolveAlias(message.guildId, word)) return;

  const userId = message.author.id;
  if (isBotOwner(userId)) {
    const { handleMessage } = await import('./commandHandler.js');
    await handleMessage(client, message);
    return;
  }

  const key = `${message.guildId}:${userId}`;
  const now = Date.now();
  if (now - (lastNotice.get(key) ?? 0) < NOTICE_EVERY_MS) return;
  lastNotice.set(key, now);
  if (lastNotice.size > 5000) for (const [k, at] of lastNotice) if (now - at > NOTICE_EVERY_MS) lastNotice.delete(k);

  await message.reply({
    embeds: [Embed.danger('Bloo Is Disabled Here').setDescription(
      `This server has been blacklisted from using Bloo.\n\n**Reason:** ${reason}\n\n` +
      `The server owner can ask about this in the Bloo community server: ${COMMUNITY_URL}`,
    ).toJSON()],
    allowedMentions: { parse: [] },
  }).catch(() => {});
}
