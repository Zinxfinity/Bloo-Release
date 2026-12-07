// ─── Server logs: channels, roles, settings, invites, threads and more ────────
// The log kinds added on 2026-11-24 (gatomutualista asked for more log
// options, "like Fluxy"). Gateway events say what changed; Fluxer's audit log
// (handlers/logging/audit.js) adds who did it and why when Bloo can see it.
// Some kinds only exist in the audit log: emoji and stickers, webhooks, bots
// added, pins, and moderators moving or disconnecting people from voice.
//
// Bloo's own changes (ticket channels, its forum posts, feed threads) are
// left out when the audit log says Bloo made them: the ticket and mod logs
// already cover those, and they'd drown everything else.
import { PermissionFlags } from '@fluxerjs/core';
import { describeUser } from '../messageLogger.js';
import { messageLink } from '../../config/instance.js';
import { postLog } from './send.js';
import { kindOn } from './settings.js';
import { findAudit, changeOf, AUDIT } from './audit.js';

const CHANNEL_TYPES = { 0: 'Text', 2: 'Voice', 4: 'Category', 5: 'Announcement', 10: 'Thread', 11: 'Thread', 12: 'Private thread', 15: 'Forum', 16: 'Media', 998: 'Link' };
const typeName = t => CHANNEL_TYPES[t] ?? 'Channel';
const yesNo = v => (v ? 'Yes' : 'No');
const hex = n => (n ? `#${Number(n).toString(16).padStart(6, '0')}` : 'Default');
const secs = n => { n = Number(n) || 0; if (!n) return 'Off'; return n < 60 ? `${n}s` : n < 3600 ? `${Math.round(n / 60)}m` : `${Math.round(n / 3600)}h`; };
const words = s => String(s).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/Tts/, 'TTS').replace(/Vad/, 'Voice Activity').replace(/Rtc/, 'RTC');
const PERMISSION_NAMES = Object.entries(PermissionFlags ?? {}).map(([name, bit]) => [words(name), BigInt(bit)]);
const big = v => { try { return BigInt(v?.bitfield ?? v ?? 0); } catch { return 0n; } };
const permsIn = bits => PERMISSION_NAMES.filter(([, b]) => (bits & b) === b && b !== 0n).map(([n]) => n);
const isMe = (client, id) => !!id && id === client.user?.id;

// Who did it, from the audit log, unless it was Bloo itself (then null and
// skip = true).
async function auditFor(client, guildId, types, match, opts) {
  const entry = await findAudit(guildId, types, match, opts);
  if (!entry) return { entry: null, by: null, skip: false };
  if (isMe(client, entry.userId)) return { entry, by: null, skip: true };
  return { entry, by: entry.userId ? await describeUser(client, guildId, entry.userId) : null, skip: false };
}

// "Name: old → new" fields for whatever changed.
function diffFields(oldObj, newObj, spec) {
  const fields = [];
  for (const [key, label, fmt = v => (v == null || v === '' ? 'None' : String(v))] of spec) {
    const a = oldObj?.[key], b = newObj?.[key];
    if (oldObj == null || a === undefined || b === undefined) continue;
    if (JSON.stringify(a ?? null) === JSON.stringify(b ?? null)) continue;
    fields.push({ name: label, value: `${fmt(a)} → ${fmt(b)}` });
  }
  return fields;
}

// ── Channels ─────────────────────────────────────────────────────────────
const CHANNEL_SPEC = [
  ['name', 'Name'], ['topic', 'Topic'], ['nsfw', 'Age-restricted', yesNo],
  ['rateLimitPerUser', 'Slowmode', secs], ['parentId', 'Category', v => (v ? `<#${v}>` : 'None')],
  ['bitrate', 'Bitrate'], ['userLimit', 'User limit', v => (v ? String(v) : 'Unlimited')],
  ['defaultAutoArchiveDuration', 'Default thread archive', v => (v ? `${v} min` : 'Default')],
];
const channelIds = ch => [['Channel ID', ch.id]];
const guildOf = ch => ch?.guildId ?? ch?.guild_id ?? null;

export async function logChannelCreate(client, ch) {
  const guildId = guildOf(ch);
  if (!guildId || !kindOn(guildId, 'channels') || [10, 11, 12].includes(ch.type)) return;
  const a = await auditFor(client, guildId, AUDIT.ChannelCreate, e => e.targetId === ch.id);
  if (a.skip) return;
  await postLog(client, guildId, 'channels', {
    icon: '➕', title: `${typeName(ch.type)} channel created`, color: 'create', channelId: ch.type === 4 ? null : ch.id,
    fields: [{ name: 'Name', value: ch.name ?? 'Unknown', inline: true }, ...(ch.parentId ? [{ name: 'Category', value: `<#${ch.parentId}>`, inline: true }] : [])],
    by: a.by, reason: a.entry?.reason ?? null, ids: channelIds(ch),
    minimal: `${typeName(ch.type).toLowerCase()} channel #${ch.name} created`,
  });
}

export async function logChannelDelete(client, ch) {
  const guildId = guildOf(ch);
  if (!guildId || !kindOn(guildId, 'channels') || [10, 11, 12].includes(ch.type)) return;
  const a = await auditFor(client, guildId, AUDIT.ChannelDelete, e => e.targetId === ch.id);
  if (a.skip) return;
  await postLog(client, guildId, 'channels', {
    icon: '➖', title: `${typeName(ch.type)} channel deleted`, color: 'delete',
    fields: [{ name: 'Name', value: `#${ch.name ?? 'unknown'}`, inline: true }, ...(ch.parentId ? [{ name: 'Category', value: `<#${ch.parentId}>`, inline: true }] : [])],
    by: a.by, reason: a.entry?.reason ?? null, ids: channelIds(ch),
    minimal: `${typeName(ch.type).toLowerCase()} channel #${ch.name} deleted`,
  });
}

function overwritesOf(ch) {
  try {
    const list = ch?.permissionOverwrites?.toJSON?.() ?? ch?.permission_overwrites ?? [];
    return new Map(list.map(o => [String(o.id), { type: Number(o.type), allow: big(o.allow), deny: big(o.deny) }]));
  } catch { return new Map(); }
}

export async function logChannelUpdate(client, oldCh, ch) {
  const guildId = guildOf(ch);
  if (!guildId || !oldCh || [10, 11, 12].includes(ch.type)) return;
  // Settings.
  if (kindOn(guildId, 'channels')) {
    const fields = diffFields(oldCh, ch, CHANNEL_SPEC);
    if (fields.length) {
      const a = await auditFor(client, guildId, AUDIT.ChannelUpdate, e => e.targetId === ch.id);
      if (!a.skip) {
        await postLog(client, guildId, 'channels', {
          icon: '🛠️', title: `${typeName(ch.type)} channel changed`, color: 'update', channelId: ch.type === 4 ? null : ch.id,
          fields, by: a.by, reason: a.entry?.reason ?? null, ids: channelIds(ch),
          minimal: `#${ch.name} changed: ${fields.map(f => f.name.toLowerCase()).join(', ')}`,
        });
      }
    }
  }
  // Permission overwrites.
  if (kindOn(guildId, 'permissions')) {
    const before = overwritesOf(oldCh), after = overwritesOf(ch);
    const lines = [];
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const o = before.get(id), n = after.get(id);
      const who = (n ?? o).type === 1 ? `<@${id}>` : id === guildId ? '@everyone' : `<@&${id}>`;
      if (!o) { lines.push(`${who}: added${n.allow ? `, allowed ${permsIn(n.allow).join(', ')}` : ''}${n.deny ? `, denied ${permsIn(n.deny).join(', ')}` : ''}`); continue; }
      if (!n) { lines.push(`${who}: removed (back to the role's own permissions)`); continue; }
      const nowAllowed = permsIn(n.allow & ~o.allow), nowDenied = permsIn(n.deny & ~o.deny);
      const reset = permsIn((o.allow | o.deny) & ~(n.allow | n.deny));
      const parts = [nowAllowed.length && `allowed ${nowAllowed.join(', ')}`, nowDenied.length && `denied ${nowDenied.join(', ')}`, reset.length && `reset ${reset.join(', ')}`].filter(Boolean);
      if (parts.length) lines.push(`${who}: ${parts.join('; ')}`);
    }
    if (lines.length) {
      const a = await auditFor(client, guildId, [AUDIT.OverwriteCreate, AUDIT.OverwriteUpdate, AUDIT.OverwriteDelete], e => e.targetId === ch.id);
      if (!a.skip) {
        await postLog(client, guildId, 'permissions', {
          icon: '🔐', title: 'Channel permissions changed', color: 'update', channelId: ch.type === 4 ? null : ch.id,
          ...(ch.type === 4 ? { fields: [{ name: 'Category', value: ch.name ?? ch.id }] } : {}),
          body: { name: 'Changes', value: lines.join('\n') },
          by: a.by, reason: a.entry?.reason ?? null, ids: channelIds(ch),
          minimal: `permissions changed on #${ch.name}`,
        });
      }
    }
  }
}

// ── Roles ────────────────────────────────────────────────────────────────
export async function logRoleCreate(client, role) {
  const guildId = role?.guildId;
  if (!guildId || !kindOn(guildId, 'serverroles')) return;
  const a = await auditFor(client, guildId, AUDIT.RoleCreate, e => e.targetId === role.id);
  if (a.skip) return;
  await postLog(client, guildId, 'serverroles', {
    icon: '🆕', title: 'Role created', color: 'create',
    fields: [{ name: 'Role', value: `<@&${role.id}> (${role.name})`, inline: true }, { name: 'Colour', value: hex(role.color), inline: true }],
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Role ID', role.id]], minimal: `role ${role.name} created`,
  });
}

export async function logRoleDelete(client, role, guildId, roleId) {
  guildId = guildId ?? role?.guildId;
  roleId = roleId ?? role?.id;
  if (!guildId || !kindOn(guildId, 'serverroles')) return;
  const a = await auditFor(client, guildId, AUDIT.RoleDelete, e => e.targetId === roleId);
  if (a.skip) return;
  const name = role?.name ?? changeOf(a.entry, 'name')?.oldValue ?? 'Unknown';
  await postLog(client, guildId, 'serverroles', {
    icon: '🗑️', title: 'Role deleted', color: 'delete',
    fields: [{ name: 'Role', value: String(name), inline: true }],
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Role ID', roleId]], minimal: `role ${name} deleted`,
  });
}

export async function logRoleUpdate(client, oldRole, role) {
  const guildId = role?.guildId;
  if (!guildId || !oldRole || !kindOn(guildId, 'serverroles')) return;
  const fields = diffFields(oldRole, role, [['name', 'Name'], ['color', 'Colour', hex], ['hoist', 'Shown separately', yesNo], ['mentionable', 'Mentionable', yesNo]]);
  const was = big(oldRole.permissions), now = big(role.permissions);
  if (was !== now) {
    const added = permsIn(now & ~was), removed = permsIn(was & ~now);
    if (added.length) fields.push({ name: 'Permissions added', value: added.join(', ') });
    if (removed.length) fields.push({ name: 'Permissions removed', value: removed.join(', ') });
  }
  if (!fields.length) return; // a reorder only
  const a = await auditFor(client, guildId, AUDIT.RoleUpdate, e => e.targetId === role.id);
  if (a.skip) return;
  await postLog(client, guildId, 'serverroles', {
    icon: '🎨', title: 'Role changed', color: 'update',
    description: `<@&${role.id}> (${role.name})`, fields,
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Role ID', role.id]],
    minimal: `role ${role.name} changed: ${fields.map(f => f.name.toLowerCase()).join(', ')}`,
  });
}

// ── Server settings ──────────────────────────────────────────────────────
const LEVELS = ['None', 'Low', 'Medium', 'High', 'Highest'];
const GUILD_SPEC = [
  ['name', 'Name'], ['icon', 'Icon', v => (v ? 'Set' : 'None')], ['banner', 'Banner', v => (v ? 'Set' : 'None')],
  ['splash', 'Invite background', v => (v ? 'Set' : 'None')], ['vanityURLCode', 'Vanity invite'],
  ['verificationLevel', 'Verification level', v => LEVELS[v] ?? String(v)],
  ['explicitContentFilter', 'Media scanning', v => ['Off', 'Members without roles', 'Everyone'][v] ?? String(v)],
  ['defaultMessageNotifications', 'Default notifications', v => (v ? 'Mentions only' : 'All messages')],
  ['afkChannelId', 'AFK channel', v => (v ? `<#${v}>` : 'None')], ['afkTimeout', 'AFK timeout', secs],
  ['systemChannelId', 'System messages channel', v => (v ? `<#${v}>` : 'None')],
  ['rulesChannelId', 'Rules channel', v => (v ? `<#${v}>` : 'None')],
  ['ownerId', 'Owner', v => (v ? `<@${v}>` : 'None')], ['mfaLevel', 'Moderator 2FA', v => (v ? 'Required' : 'Off')],
  ['nsfwLevel', 'Age rating'],
];
export async function logServerUpdate(client, oldGuild, guild) {
  const guildId = guild?.id;
  if (!guildId || !oldGuild || !kindOn(guildId, 'server')) return;
  const fields = diffFields(oldGuild, guild, GUILD_SPEC);
  if (!fields.length) return;
  const a = await auditFor(client, guildId, AUDIT.GuildUpdate, () => true);
  if (a.skip) return;
  await postLog(client, guildId, 'server', {
    icon: '🏰', title: 'Server settings changed', color: 'update', fields,
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Server ID', guildId]],
    minimal: `server settings changed: ${fields.map(f => f.name.toLowerCase()).join(', ')}`,
  });
}

// ── Invites ──────────────────────────────────────────────────────────────
export async function logInviteCreate(client, invite) {
  const guildId = invite?.guildId ?? invite?.guild?.id ?? invite?.guildSnapshot?.id ?? null;
  if (!guildId || !kindOn(guildId, 'invites')) return;
  if (isMe(client, invite.inviter?.id)) return;
  const channelId = invite.channelSnapshot?.id ?? invite.channelId ?? null;
  const by = invite.inviter?.id ? await describeUser(client, guildId, invite.inviter.id, invite.inviter) : null;
  await postLog(client, guildId, 'invites', {
    icon: '✉️', title: 'Invite created', color: 'create', channelId,
    fields: [
      { name: 'Code', value: `\`${invite.code}\``, inline: true },
      { name: 'Expires', value: invite.maxAge ? `after ${secs(invite.maxAge)}` : 'Never', inline: true },
      { name: 'Uses', value: invite.maxUses ? `up to ${invite.maxUses}` : 'Unlimited', inline: true },
      ...(invite.temporary ? [{ name: 'Temporary membership', value: 'Yes', inline: true }] : []),
    ],
    by, ids: [['Invite', invite.code]], minimal: `invite ${invite.code} created`,
  }, { where: channelId });
}

export async function logInviteDelete(client, payload) {
  const guildId = payload?.guildId;
  if (!guildId || !kindOn(guildId, 'invites')) return;
  const a = await auditFor(client, guildId, AUDIT.InviteDelete, e => changeOf(e, 'code')?.oldValue === payload.code || e.targetId === payload.code);
  if (a.skip) return;
  await postLog(client, guildId, 'invites', {
    icon: '📪', title: 'Invite deleted', color: 'delete', channelId: payload.channelId ?? null,
    fields: [{ name: 'Code', value: `\`${payload.code}\``, inline: true }],
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Invite', payload.code]], minimal: `invite ${payload.code} deleted`,
  }, { where: payload.channelId });
}

// ── Threads and forum posts ──────────────────────────────────────────────
const threadWord = (client, t) => ([15, 16].includes(client.channels?.cache?.get?.(t?.parentId)?.type) ? 'Forum post' : 'Thread');
export async function logThreadCreate(client, thread) {
  const guildId = guildOf(thread);
  if (!guildId || !kindOn(guildId, 'threads') || isMe(client, thread.ownerId)) return;
  const owner = thread.ownerId ? await describeUser(client, guildId, thread.ownerId) : null;
  await postLog(client, guildId, 'threads', {
    icon: '🧵', title: `${threadWord(client, thread)} created`, color: 'create', channelId: thread.id,
    fields: [{ name: 'Name', value: thread.name ?? 'Unknown', inline: true }, ...(thread.parentId ? [{ name: 'In', value: `<#${thread.parentId}>`, inline: true }] : [])],
    by: owner, ids: [['Thread ID', thread.id]], minimal: `thread ${thread.name} created`,
  }, { where: thread.parentId });
}

export async function logThreadUpdate(client, oldThread, thread) {
  const guildId = guildOf(thread);
  if (!guildId || !oldThread || !kindOn(guildId, 'threads')) return;
  const fields = diffFields(oldThread, thread, [['name', 'Name'], ['archived', 'Archived', yesNo], ['locked', 'Locked', yesNo], ['rateLimitPerUser', 'Slowmode', secs]]);
  if (!fields.length) return;
  const a = await auditFor(client, guildId, AUDIT.ChannelUpdate, e => e.targetId === thread.id, { waitMs: 1000 });
  if (a.skip || (!a.entry && isMe(client, thread.ownerId))) return; // Bloo closing its own heist or log threads
  await postLog(client, guildId, 'threads', {
    icon: '🧵', title: `${threadWord(client, thread)} changed`, color: 'update', channelId: thread.id, fields,
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Thread ID', thread.id]],
    minimal: `thread ${thread.name} changed: ${fields.map(f => f.name.toLowerCase()).join(', ')}`,
  }, { where: thread.parentId });
}

export async function logThreadDelete(client, thread) {
  const guildId = guildOf(thread);
  if (!guildId || !kindOn(guildId, 'threads')) return;
  const a = await auditFor(client, guildId, AUDIT.ChannelDelete, e => e.targetId === thread.id);
  if (a.skip) return;
  await postLog(client, guildId, 'threads', {
    icon: '🧵', title: 'Thread deleted', color: 'delete',
    fields: [{ name: 'Name', value: thread.name ?? 'Unknown', inline: true }, ...(thread.parentId ? [{ name: 'In', value: `<#${thread.parentId}>`, inline: true }] : [])],
    by: a.by, reason: a.entry?.reason ?? null, ids: [['Thread ID', thread.id]], minimal: `thread ${thread.name ?? thread.id} deleted`,
  }, { where: thread.parentId });
}

// ── Reactions cleared ────────────────────────────────────────────────────
export async function logReactionsCleared(client, payload) {
  const { guildId, channelId, messageId } = payload ?? {};
  if (!guildId || !kindOn(guildId, 'reactions')) return;
  await postLog(client, guildId, 'reactions', {
    icon: '🧽', title: 'Reactions cleared', color: 'neutral', channelId,
    description: 'Every reaction on a message was removed at once.',
    link: messageLink(guildId, channelId, messageId), ids: [['Message ID', messageId]],
    minimal: 'reactions cleared from a message',
  }, { where: channelId });
}

// ── Kinds that only come from the audit log ──────────────────────────────
// Called for every audit entry (events/guild/guildAuditLogEntryCreate.js).
const emojiText = (name, id) => (id && name ? `<:${name}:${id}> ${name}` : name ?? 'Unknown');
export async function logFromAudit(client, entry) {
  const guildId = entry?.guildId;
  const t = entry?.actionType;
  if (!guildId || isMe(client, entry.userId)) return;
  const by = entry.userId ? await describeUser(client, guildId, entry.userId).catch(() => null) : null;
  const reason = entry.reason ?? null;
  const name = changeOf(entry, 'name');
  const base = { by, reason };

  if ([AUDIT.EmojiCreate, AUDIT.EmojiUpdate, AUDIT.EmojiDelete, AUDIT.StickerCreate, AUDIT.StickerUpdate, AUDIT.StickerDelete].includes(t)) {
    if (!kindOn(guildId, 'emoji')) return;
    const sticker = t >= AUDIT.StickerCreate;
    const what = sticker ? 'Sticker' : 'Emoji';
    const verb = [AUDIT.EmojiCreate, AUDIT.StickerCreate].includes(t) ? 'added' : [AUDIT.EmojiDelete, AUDIT.StickerDelete].includes(t) ? 'removed' : 'renamed';
    const now = name?.newValue ?? null, was = name?.oldValue ?? null;
    return postLog(client, guildId, 'emoji', {
      ...base, icon: sticker ? '🏷️' : '😀', title: `${what} ${verb}`, color: verb === 'added' ? 'create' : verb === 'removed' ? 'delete' : 'update',
      fields: verb === 'renamed' ? [{ name: 'Name', value: `${was ?? '?'} → ${now ?? '?'}` }]
        : [{ name: what, value: sticker ? String(now ?? was ?? 'Unknown') : emojiText(now ?? was, verb === 'added' ? entry.targetId : null) }],
      ids: [[`${what} ID`, entry.targetId ?? 'unknown']], minimal: `${what.toLowerCase()} ${now ?? was ?? ''} ${verb}`,
    });
  }
  if ([AUDIT.WebhookCreate, AUDIT.WebhookUpdate, AUDIT.WebhookDelete].includes(t)) {
    if (!kindOn(guildId, 'webhooks')) return;
    const verb = t === AUDIT.WebhookCreate ? 'created' : t === AUDIT.WebhookDelete ? 'deleted' : 'changed';
    const channel = changeOf(entry, 'channel_id');
    const fields = [
      { name: 'Name', value: name ? (verb === 'changed' && name.oldValue ? `${name.oldValue} → ${name.newValue}` : String(name.newValue ?? name.oldValue)) : 'Unknown', inline: true },
      ...(channel ? [{ name: 'Channel', value: verb === 'changed' && channel.oldValue ? `<#${channel.oldValue}> → <#${channel.newValue}>` : `<#${channel.newValue ?? channel.oldValue}>`, inline: true }] : []),
    ];
    return postLog(client, guildId, 'webhooks', {
      ...base, icon: '🪝', title: `Webhook ${verb}`, color: verb === 'created' ? 'create' : verb === 'deleted' ? 'delete' : 'update',
      fields, ids: [['Webhook ID', entry.targetId ?? 'unknown']], minimal: `webhook ${verb}`,
    });
  }
  if (t === AUDIT.BotAdd) {
    if (!kindOn(guildId, 'bots')) return;
    const bot = entry.targetId ? await describeUser(client, guildId, entry.targetId).catch(() => null) : null;
    return postLog(client, guildId, 'bots', {
      ...base, icon: '🤖', title: 'Bot added', color: 'create', user: bot ?? undefined, userLabel: 'Bot',
      ids: [['Bot ID', entry.targetId ?? 'unknown']], minimal: 'bot added',
    });
  }
  if (t === AUDIT.MessagePin || t === AUDIT.MessageUnpin) {
    if (!kindOn(guildId, 'pins')) return;
    const channelId = entry.options?.channel_id ?? null, messageId = entry.options?.message_id ?? null;
    const author = entry.targetId ? await describeUser(client, guildId, entry.targetId).catch(() => null) : null;
    return postLog(client, guildId, 'pins', {
      ...base, icon: '📌', title: t === AUDIT.MessagePin ? 'Message pinned' : 'Message unpinned', color: 'move', channelId,
      user: author ?? undefined, userLabel: 'Author',
      ...(channelId && messageId ? { link: messageLink(guildId, channelId, messageId) } : {}),
      ids: messageId ? [['Message ID', messageId]] : [], minimal: t === AUDIT.MessagePin ? 'message pinned' : 'message unpinned',
    }, { where: channelId });
  }
  if (t === AUDIT.MemberMove || t === AUDIT.MemberDisconnect) {
    if (!kindOn(guildId, 'voicemod')) return;
    const count = Number(entry.options?.count) || 1;
    const channelId = entry.options?.channel_id ?? null;
    const target = entry.targetId ? await describeUser(client, guildId, entry.targetId).catch(() => null) : null;
    const moved = t === AUDIT.MemberMove;
    return postLog(client, guildId, 'voicemod', {
      ...base, icon: moved ? '↪️' : '⏏️', title: moved ? 'Moved by a moderator' : 'Disconnected by a moderator', color: 'move',
      ...(target ? { user: target } : { description: `${count} member${count === 1 ? '' : 's'}` }),
      ...(moved && channelId ? { fields: [{ name: 'Moved to', value: `<#${channelId}>`, inline: true }] } : {}),
      ids: target ? [['User ID', target.id]] : [], minimal: moved ? `moved to <#${channelId}> by a moderator` : 'disconnected by a moderator',
    });
  }
  return null;
}
