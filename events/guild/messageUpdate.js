import { Events } from '@fluxerjs/core';
import * as resilience from '../../handlers/resilience.js';

let _logMessageEdit    = null;
let _runWordFilter     = null;
let _handleStarredEdit = null;
let _runAutomod        = null;
let _enforceLink       = null;
let _cachedMember      = null;

// An edit runs the same checks as a new message, on a message built here so
// every check sees the same author, roles and text. fluxerjs hands over a
// PartialMessage when the edited message wasn't cached and the update didn't
// carry its author: no author (so every check quietly skipped it), no member
// (so exempt roles didn't apply) and no delete() (so a blocked edit was
// punished but stayed up). Those are filled in below; the filters delete
// through utils/messageScope.js deleteMessage, which falls back to REST.
export default {
  name: Events.MessageUpdate,
  once: false,

  async execute(client, oldMessage, newMessage) {
    if (newMessage.author?.bot) return;

    // v3: an uncached update delivers newMessage as a PartialMessage too, not
    // just oldMessage. Fall back to a channel fetch for guildId the same way
    // messageDelete.js does, rather than trusting newMessage.guildId alone to
    // still be populated the way v2 always guaranteed.
    const channelId = newMessage.channelId;
    if (!channelId) return;

    let guildId = newMessage.guildId ?? newMessage.channel?.guildId ?? null;
    if (!guildId) {
      const channel = client.channels?.cache?.get(channelId)
        ?? await client.channels.fetch(channelId).catch(() => null);
      guildId = channel?.guildId ?? null;
    }
    if (!guildId) return;

    // Content unchanged, skip (e.g. embed unfurl). oldMessage is null when
    // the message wasn't in the local cache, can't diff, so fall through.
    if (oldMessage && oldMessage.content === newMessage.content) return;

    // Who wrote it and what it says now. A partial edit with no author is
    // fetched once; one that still can't be placed is left alone.
    let author = newMessage.author ?? null;
    let content = newMessage.content ?? null;
    if (!author?.id || content == null) {
      const raw = await client.rest.get(`/channels/${channelId}/messages/${newMessage.id}`).catch(() => null);
      if (raw?.author?.id && !author?.id) author = { id: raw.author.id, username: raw.author.username, bot: !!raw.author.bot };
      if (content == null && typeof raw?.content === 'string') content = raw.content;
    }
    if (!author?.id || author.bot || content == null) return;
    if (oldMessage && oldMessage.content === content) return;

    let member = null;
    try { member = newMessage.member ?? null; } catch { /* partial: no member getter */ }
    if (!member) {
      if (!_cachedMember) {
        const mod = await import('../../handlers/staffSystem.js').catch(() => null);
        _cachedMember = mod?.cachedMember ?? (async () => null);
      }
      member = await _cachedMember(client, guildId, author.id).catch(() => null);
    }

    // Own properties shadow the message's getters (member is one).
    const msg = Object.create(newMessage, {
      guildId: { value: guildId, enumerable: true },
      author:  { value: author, enumerable: true },
      member:  { value: member, enumerable: true },
      content: { value: content, enumerable: true },
    });

    if (!_logMessageEdit) {
      const mod = await import('../../handlers/messageLogger.js').catch(() => null);
      _logMessageEdit = mod?.logMessageEdit ?? (() => {});
    }
    await resilience.runLight('messageLogger.logMessageEdit', () => _logMessageEdit(client, oldMessage, msg, guildId));

    if (!_runWordFilter) {
      const mod = await import('../../handlers/wordFilter.js').catch(() => null);
      _runWordFilter = mod?.runWordFilter ?? (() => false);
    }
    const wordFilterBlocked = await resilience.runCritical('wordFilter.run', () => _runWordFilter(client, msg, guildId, { edited: true }), { fallback: false });
    if (wordFilterBlocked) return;

    // Automod's content checks and link enforcement used to run on new
    // messages only, so posting "hi" and editing a blocked link or invite
    // into it got straight past both.
    if (!_runAutomod) {
      const mod = await import('../../handlers/automod.js').catch(() => null);
      _runAutomod = mod?.runAutomod ?? (() => false);
    }
    if (await resilience.runCritical('automod.run', () => _runAutomod(client, msg, { edited: true }), { fallback: false })) return;
    if (!_enforceLink) {
      const mod = await import('../../handlers/linkEnforcement.js').catch(() => null);
      _enforceLink = mod?.enforceLink ?? (() => false);
    }
    if (await resilience.runCritical('linkEnforcement.enforceLink', () => _enforceLink(client, msg), { fallback: false })) return;

    if (!_handleStarredEdit) {
      const mod = await import('../../handlers/starboard.js').catch(() => null);
      _handleStarredEdit = mod?.handleStarredMessageEdit ?? (() => {});
    }
    await resilience.runLight('starboard.handleStarredMessageEdit', () => _handleStarredEdit(client, newMessage, guildId));
  },
};
