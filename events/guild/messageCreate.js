import { Events } from '@fluxerjs/core';
import { handleMessage } from '../../handlers/commandHandler.js';
import * as resilience from '../../handlers/resilience.js';
import { hasBody } from '../../utils/messageScope.js';

// Lazy imports, handlers loaded on first use to avoid circular deps at boot
let _handleXpMessage  = null;
let _runWordFilter    = null;
let _runAutomod       = null;
let _enforceLink      = null;
let _captureMessage   = null;
let _logMessageSent   = null;
let _recordActivity   = null;
let _handleAppealDM   = null;
let _handleConfessDM  = null;
let _handleServerConfession = null;
let _handleDmResponse = null;
let _auditLinks       = null;
let _rememberMember   = null;
let _heistInput       = null;
let _onStickyMessage  = null;
let _runSafeword      = null;

export default {
  name: Events.MessageCreate,
  once: false,

  async execute(client, message) {
    // Gateway-activity bumping (for the watchdog's WS-silence check) now
    // happens once, generically, in events/client/ready.js via
    // client.ws.on('dispatch', ...), which covers this event too.

    // ── Sticky messages ─────────────────────────────────────────────────────
    // Before the bot check: feed posts and other bots push a sticky up too.
    // Bloo's own sticky post is ignored inside the handler.
    if (message.guildId) {
      _onStickyMessage ??= (await import('../../handlers/stickyMessages.js').catch(() => null))?.onStickyChannelMessage ?? (() => {});
      resilience.runLight('sticky.onMessage', () => _onStickyMessage(client, message));
    }

    if (message.author?.bot) return;

    // The author's roles came with this message. Remember them so automod,
    // the word filter and link enforcement don't fetch the member again.
    if (message.guildId && message.member) {
      _rememberMember ??= (await import('../../handlers/staffSystem.js').catch(() => null))?.rememberMember ?? (() => {});
      _rememberMember(message.guildId, message.author?.id, message.member);
    }

    // ── DM routing, appeal, confession, and captcha DM handlers ──────────
    if (!message.guildId) {
      const content = message.content?.trim().toLowerCase() ?? '';
      if (content === 'appeal' || content.startsWith('appeal ')) {
        if (!_handleAppealDM) {
          try { ({ handleAppealDM: _handleAppealDM } = await import('../../commands/moderation/appeal.js')); } catch { _handleAppealDM = () => {}; }
        }
        await _handleAppealDM(message, client).catch(() => {});
        return;
      }
      if (content.includes('confess')) {
        if (!_handleConfessDM) {
          try { ({ handleConfessDM: _handleConfessDM } = await import('../../commands/fun/confess.js')); } catch { _handleConfessDM = async () => false; }
        }
        // Returns false for a DM that only happens to contain the word.
        if (await _handleConfessDM(message, client).catch(() => true)) return;
      }

      // ── DM captcha response ─────────────────────────────────────────────
      if (!_handleDmResponse) {
        const mod = await import('../../handlers/antiRaid/index.js').catch(() => null);
        _handleDmResponse = mod?.handleDmResponse ?? null;
      }
      if (_handleDmResponse) {
        try {
          // db.js only has a default export, `const { db } = ...` always
          // destructured undefined, so db.prepare() below threw a TypeError
          // caught by this block's own try/catch, silently. That made every
          // DM reply to an in-DM captcha do nothing at all, the member's
          // code was never even looked up, let alone checked.
          const { default: db } = await import('../../db.js');
          const sessions = db.prepare(
            `SELECT guild_id FROM dm_captcha_sessions WHERE user_id = ? AND expires_at > unixepoch()`
          ).all(message.author.id);

          for (const { guild_id } of sessions) {
            const result = await _handleDmResponse(client, guild_id, message.author.id, message.content ?? '');
            if (result.expired) {
              await message.reply('Your verification session has expired. Please rejoin the server to get a new code.').catch(() => {});
            } else if (result.tooManyAttempts) {
              await message.reply('Too many incorrect attempts. Please rejoin the server to restart verification.').catch(() => {});
            } else if (result.verified) {
              await message.reply('You\'re verified! You now have access to the server.').catch(() => {});
            } else if (result.roleFailed) {
              await message.reply('Code correct, but I couldn\'t assign your role. Please contact a server admin.').catch(() => {});
            } else if (typeof result.remaining === 'number') {
              await message.reply(`Incorrect code. **${result.remaining}** attempt${result.remaining === 1 ? '' : 's'} remaining.`).catch(() => {});
            }
            return;
          }
        } catch { /* non-fatal */ }
      }

      // Anything else falls through to the command handler's own small
      // DM-allowlist (currently just `remind`), everything else it sees
      // gets silently ignored there too.
      await handleMessage(client, message);
      return;
    }

    // ── Confessions typed in the server ─────────────────────────────────────
    // Ahead of everything below on purpose. The transcript capture, message
    // log, automod and word filter logs all record the author, which would
    // undo the anonymity. A confession stops here.
    if (message.content) {
      if (!_handleServerConfession) {
        const mod = await import('../../commands/fun/confess.js').catch(() => null);
        _handleServerConfession = mod?.handleServerConfession ?? (async () => false);
      }
      if (await _handleServerConfession(client, message).catch(() => true)) return;
    }

    // ── Ticket transcript capture (light, part of ticketSystem, not the
    // hot path itself) ─────────────────────────────────────────────────────
    // Deliberately ahead of the hasBody bail below: an
    // image/attachment-only message (no text) is exactly the kind of thing
    // that shows up in a ticket and still needs to end up in the transcript,
    // not just text messages.
    if (!_captureMessage) {
      const mod = await import('../../handlers/ticketTranscript.js').catch(() => null);
      _captureMessage = mod?.captureMessage ?? (() => {});
    }
    await resilience.runLight('ticketSystem.captureMessage', () => _captureMessage(message));

    // Text, a forward or attachments all go on to the log and the filters.
    // A picture-only message used to stop here, so image spam never counted
    // towards automod's message spam and never reached the message log, and a
    // forward (its text lives in messageSnapshots) skipped every filter.
    if (!hasBody(message)) return;
    const hasText = !!message.content;

    // ── Analytics (light) ────────────────────────────────────────────────────
    if (!_recordActivity) {
      const mod = await import('../../handlers/analyticsSystem.js').catch(() => null);
      _recordActivity = mod?.recordActivity ?? (() => {});
    }
    await resilience.runLight('analytics.recordActivity', () => _recordActivity(message.guildId, message.author.id));

    // ── Message log (light) ──────────────────────────────────────────────────
    if (!_logMessageSent) {
      const mod = await import('../../handlers/messageLogger.js').catch(() => null);
      _logMessageSent = mod?.logMessageSent ?? (() => {});
    }
    await resilience.runLight('messageLogger.logMessageSent', () => _logMessageSent(client, message));

    // ── Automod (critical) ───────────────────────────────────────────────────
    if (!_runAutomod) {
      const mod = await import('../../handlers/automod.js').catch(() => null);
      _runAutomod = mod?.runAutomod ?? (() => false);
    }
    const automodBlocked = await resilience.runCritical('automod.run', () => _runAutomod(client, message), { fallback: false });
    if (automodBlocked) return;

    // ── Word filter (critical) ───────────────────────────────────────────────
    if (!_runWordFilter) {
      const mod = await import('../../handlers/wordFilter.js').catch(() => null);
      _runWordFilter = mod?.runWordFilter ?? (() => false);
    }
    const wordFilterBlocked = await resilience.runCritical('wordFilter.run', () => _runWordFilter(client, message), { fallback: false });
    if (wordFilterBlocked) return;

    // ── Link enforcement (critical) ──────────────────────────────────────────
    // Was runLight when this only ever deleted a message. Now that its
    // severity/age_gate/strike modes can also timeout, kick, or ban, it
    // matches CONTRIBUTING.internal.md's own criteria for the critical tier
    // (automod, the word filter, anything gating who can access a server),
    // same as the two handlers directly above it.
    if (!_enforceLink) {
      const mod = await import('../../handlers/linkEnforcement.js').catch(() => null);
      _enforceLink = mod?.enforceLink ?? (() => false);
    }
    const linkBlocked = await resilience.runCritical('linkEnforcement.enforceLink', () => _enforceLink(client, message), { fallback: false });
    // Same as automod/word filter above: a removed message stops here. The
    // link auditor below used to repost it anyway, putting the blocked link
    // straight back into the channel under the bot's name.
    if (linkBlocked) return;

    // ── Safeword (critical) ─────────────────────────────────────────────────
    // After the three checks above, so a message they removed never sets it
    // off. A message that is the server's safeword stops here, used or
    // refused, so it isn't also read as a command or a tag.
    if (!_runSafeword) {
      const mod = await import('../../handlers/safeWord.js').catch(() => null);
      _runSafeword = mod?.runSafeword ?? (async () => false);
    }
    if (await resilience.runCritical('safeword.run', () => _runSafeword(client, message), { fallback: false })) return;

    // ── XP (light) ──────────────────────────────────────────────────────────
    // After the filters: a message automod, the word filter or link
    // enforcement removed used to earn XP (and could level someone up) first.
    if (!_handleXpMessage) {
      const mod = await import('../../handlers/xpSystem.js').catch(() => null);
      _handleXpMessage = mod?.handleXpMessage ?? (() => {});
    }
    if (hasText) await resilience.runLight('xp.handleMessage', () => _handleXpMessage(client, message));

    // ── Link Auditor (light) ──────────────────────────────────────────────
    if (!_auditLinks) {
      const mod = await import('../../handlers/linkAuditor.js').catch(() => null);
      _auditLinks = mod?.auditMessage ?? (() => {});
    }
    await resilience.runLight('linkAuditor.auditMessage', () => _auditLinks(client, message));

    // Heists and commands are typed.
    if (!hasText) return;

    // ── Heist input (light) ──────────────────────────────────────────────
    // "join face", "go", "2" and the like, typed where a heist is running.
    // Checks an in-memory set of channels first, so it costs nothing anywhere else.
    // Never loaded where the economy is off (ECONOMY_ENABLED=false, or the release build).
    if (!_heistInput) {
      const { economyEnabled } = await import('../../config/features.js');
      const mod = economyEnabled() ? await import('../../handlers/economy/heist/input.js').catch(() => null) : null;
      _heistInput = mod?.handleHeistMessage ?? (async () => false);
    }
    if (await resilience.runLight('heist.input', () => _heistInput(client, message))) return;

    // ── Command routing ───────────────────────────────────────────────────
    // Custom commands/tags are resolved inside handleMessage, after real
    // commands and aliases, the shadow-ban check, and channel restrictions.
    // They used to run first here, so a tag named "ban" replaced !ban for
    // everyone and shadow-banned users could still trigger tags.
    await handleMessage(client, message);
  },
};
