import { describeUser, userTag, memberNick } from './messageLogger.js';
import { getTrackedMember } from './memberTracking.js';
import { postLog } from './logging/send.js';
import { kindOn, includeBots, isIgnoredChannel } from './logging/settings.js';
import { findAudit, changeOf, AUDIT } from './logging/audit.js';

// Joins, leaves, role changes, name changes and voice. Their switches live on
// modlog_config (kinds joins, leaves, roles, nicks, voice in
// handlers/logging/kinds.js); since 2026-11-24 they post through
// handlers/logging like every other log, in the server's style (detailed,
// minimal or embed) and to the Members or Voice group's channel or post.

// ─── Helpers ──────────────────────────────────────────────────────────────────
const nowSec = () => Math.floor(Date.now() / 1000);

function lengthOf(secs) {
  const days = Math.floor(secs / 86400), hours = Math.floor((secs % 86400) / 3600), mins = Math.floor((secs % 3600) / 60);
  return days > 0 ? `${days}d ${hours}h ${mins}m` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

// Role names from the gateway cache, asking Fluxer only if it's empty.
async function roleNames(client, guildId) {
  const names = new Map();
  try {
    const roles = client.guilds?.get?.(guildId)?.roles;
    const list = roles ? (typeof roles.values === 'function' ? [...roles.values()] : Object.values(roles)) : [];
    for (const r of list) if (r?.id) names.set(String(r.id), r.name);
  } catch { /* fall through */ }
  if (!names.size) {
    const roles = await client.rest.get(`/guilds/${guildId}/roles`).catch(() => []);
    if (Array.isArray(roles)) for (const r of roles) names.set(String(r.id), r.name);
  }
  return names;
}

// ─── logMemberJoin ────────────────────────────────────────────────────────────
export async function logMemberJoin(client, member) {
  const guildId = member.guild?.id ?? member.guildId;
  if (!kindOn(guildId, 'joins')) return;
  const userId = member.user?.id ?? member.id;
  const createdRaw = member.user?.createdAt ?? null;
  const createdMs  = createdRaw ? new Date(createdRaw).getTime() : null;
  const created = createdMs && !isNaN(createdMs) ? Math.floor(createdMs / 1000) : null;
  await postLog(client, guildId, 'joins', {
    icon: '📥', title: 'Member joined', color: 'create',
    user: { id: userId, tag: userTag(member.user) ?? 'Unknown user' },
    fields: created ? [{ name: 'Account created', value: `<t:${created}:F> (<t:${created}:R>)` }] : [],
    ids: [['User ID', userId]],
    minimal: `joined${created ? `, account made <t:${created}:R>` : ''}`,
  });
}

// ─── logMemberLeave ───────────────────────────────────────────────────────────
export async function logMemberLeave(client, member) {
  const guildId = member.guild?.id ?? member.guildId;
  if (!kindOn(guildId, 'leaves')) return;
  const userId = member.user?.id ?? member.id;
  // Fluxer exposes joinedAt as a Date object. v3: GuildMemberRemove's member
  // is a PartialGuildMember and never carries joinedAt at all, even for
  // long-standing members, fall back to the live-synced tracking table.
  const joinedAtValue = member.joinedAt ?? getTrackedMember(guildId, userId)?.joinedAt ?? null;
  const joinedMs = joinedAtValue instanceof Date ? joinedAtValue.getTime() : (joinedAtValue ? new Date(joinedAtValue).getTime() : null);
  const stayed = joinedMs && !isNaN(joinedMs) ? lengthOf(Math.floor((Date.now() - joinedMs) / 1000)) : null;
  await postLog(client, guildId, 'leaves', {
    icon: '📤', title: 'Member left', color: 'delete',
    user: { id: userId, tag: userTag(member.user) ?? 'Unknown user', nick: member.nick ?? member.nickname ?? null },
    fields: [{ name: 'Time in server', value: stayed ?? 'Unknown' }],
    ids: [['User ID', userId]],
    minimal: `left after ${stayed ?? 'an unknown time'}`,
  });
}

// ─── logRoleChange ────────────────────────────────────────────────────────────
export async function logRoleChange(client, guildId, userId, gained, lost) {
  if (!gained.length && !lost.length) return;
  if (!kindOn(guildId, 'roles')) return;
  const [user, names, audit] = await Promise.all([
    describeUser(client, guildId, userId),
    roleNames(client, guildId),
    findAudit(guildId, AUDIT.MemberRoleUpdate, e => e.targetId === userId),
  ]);
  const name = id => names.get(String(id)) ?? 'a deleted role';
  const by = audit?.userId && audit.userId !== userId ? await describeUser(client, guildId, audit.userId) : null;
  await postLog(client, guildId, 'roles', {
    icon: '🎭', title: 'Member roles changed', color: 'update',
    user: { ...user, nick: memberNick(client, guildId, userId) },
    fields: [
      ...(gained.length ? [{ name: 'Added', value: gained.map(id => `<@&${id}> (${name(id)})`).join(', ') }] : []),
      ...(lost.length ? [{ name: 'Removed', value: lost.map(id => `<@&${id}> (${name(id)})`).join(', ') }] : []),
    ],
    by, reason: audit?.reason ?? null,
    ids: [['User ID', userId]],
    minimal: [...gained.map(id => `+${name(id)}`), ...lost.map(id => `-${name(id)}`)].join(', '),
  });
}

// ─── logNickChange ────────────────────────────────────────────────────────────
// Server nickname changes. `user` is the member's user data from the event,
// so the entry shows their account name rather than the nickname that just
// changed.
export async function logNickChange(client, guildId, userId, oldNick, newNick, user = null) {
  if (!kindOn(guildId, 'nicks')) return;
  const [u, audit] = await Promise.all([
    describeUser(client, guildId, userId, user),
    findAudit(guildId, AUDIT.MemberUpdate, e => e.targetId === userId && !!changeOf(e, 'nick')),
  ]);
  const by = audit?.userId && audit.userId !== userId ? await describeUser(client, guildId, audit.userId) : null;
  await postLog(client, guildId, 'nicks', {
    icon: '🏷️', title: 'Nickname changed', color: 'update',
    user: u,
    before: oldNick ?? 'None', after: newNick ?? 'None',
    by, reason: audit?.reason ?? null,
    ids: [['User ID', userId]],
    minimal: `changed nickname: ${oldNick ?? 'none'} → ${newNick ?? 'none'}`,
  });
}

// ─── logUsernameChange ────────────────────────────────────────────────────────
// Account username (or tag) changes, seen when the member updates in a server
// with name-change logging on. Lets staff follow someone across renames: the
// ID stays the same. Shares the nickname-change switch.
export async function logUsernameChange(client, guildId, userId, oldUser, newUser) {
  if (!kindOn(guildId, 'nicks')) return;
  const oldTag = userTag(oldUser) ?? 'unknown';
  const newTag = userTag(newUser) ?? 'Unknown user';
  await postLog(client, guildId, 'nicks', {
    icon: '🪪', title: 'Username changed', color: 'update',
    user: { id: userId, tag: newTag },
    before: oldTag, after: newTag,
    ids: [['User ID', userId]],
    minimal: `was ${oldTag}`,
  });
}

// ─── logAvatarChange ──────────────────────────────────────────────────────────
// A member's server avatar (the one set for this server only) changing.
export async function logAvatarChange(client, guildId, userId, oldHash, newHash, user = null) {
  if (oldHash === newHash || !kindOn(guildId, 'avatars')) return;
  const u = await describeUser(client, guildId, userId, user);
  await postLog(client, guildId, 'avatars', {
    icon: '🖼️', title: newHash ? 'Server avatar changed' : 'Server avatar removed', color: 'update',
    user: { ...u, nick: memberNick(client, guildId, userId) },
    description: newHash ? 'They set a new avatar for this server.' : 'They went back to their main avatar here.',
    ids: [['User ID', userId]],
    minimal: newHash ? 'changed their server avatar' : 'removed their server avatar',
  });
}

// ─── logVoiceState ────────────────────────────────────────────────────────────
// Voice channel joins, leaves and moves (switch: log_voice). Fluxer's
// VOICE_STATE_UPDATE only says where someone is now, so where they were is
// remembered here, seeded from the voice states each server sends when the
// bot connects (seedVoiceStates). Mute, deafen, video and screen-share
// changes keep the same channel and aren't logged.
//
// Bots are left out unless the message log's "bot messages" switch is on,
// channels on the log's ignore list are skipped, and the Voice group has a
// per-minute limit (handlers/logging/send.js) so a busy voice server can't
// flood the log channel or Fluxer's rate limits.

const voiceWhere = new Map();          // `${guildId}:${userId}` -> channelId

export function seedVoiceStates(guildId, states = []) {
  for (const s of states) {
    if (s?.user_id && s.channel_id) voiceWhere.set(`${guildId}:${s.user_id}`, s.channel_id);
  }
}

export async function logVoiceState(client, d) {
  const guildId = d?.guild_id;
  const userId  = d?.user_id;
  if (!guildId || !userId) return;

  const key    = `${guildId}:${userId}`;
  const before = voiceWhere.get(key) ?? null;
  const after  = d.channel_id ?? null;
  if (after) voiceWhere.set(key, after); else voiceWhere.delete(key);
  if (before === after) return; // mute, deafen, video or stream change

  if (!kindOn(guildId, 'voice')) return;
  const known = d.member?.user ?? null;
  if (known?.bot && !includeBots(guildId)) return;
  if ((!before || isIgnoredChannel(guildId, before)) && (!after || isIgnoredChannel(guildId, after))) return;

  const u = await describeUser(client, guildId, userId, known);
  const user = { ...u, nick: d.member?.nick ?? null };
  const ids = [['User ID', userId]];
  if (before && after) {
    await postLog(client, guildId, 'voice', {
      icon: '🔀', title: 'Moved voice channel', color: 'move', user,
      fields: [{ name: 'From', value: `<#${before}>`, inline: true }, { name: 'To', value: `<#${after}>`, inline: true }],
      ids, minimal: `moved from <#${before}> to <#${after}>`,
    });
  } else if (after) {
    await postLog(client, guildId, 'voice', {
      icon: '🔊', title: 'Joined voice', color: 'create', user, channelId: after,
      description: `<@${userId}> joined a voice channel`, ids, minimal: `joined <#${after}>`,
    });
  } else {
    await postLog(client, guildId, 'voice', {
      icon: '🔇', title: 'Left voice', color: 'delete', user, channelId: before,
      description: `<@${userId}> left a voice channel`, ids, minimal: `left <#${before}>`,
    });
  }
}
