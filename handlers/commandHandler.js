import db from '../db.js';
import { channelScope } from '../utils/messageScope.js';
import logger from '../utils/logger.js';
import { Embed } from '../config/embeds.js';
import { Permissions } from '../config/guildPermissions.js';
import * as resilience from './resilience.js';
import { findForeignChannelArg } from '../utils/channelGuard.js';
import { isExempt, betaCommandOpen } from './devExempt.js'; // dev-exempt
import { isFormError, formErrors, describeFluxerError, routeOf, errorRef } from '../utils/fluxerErrors.js';

// ─── Cooldown store ───────────────────────────────────────────────────────────
// Map<commandName, Map<userId, lastUsedAt>> (see Gate 3)
const cooldowns = new Map();

// ─── Quarantine ───────────────────────────────────────────────────────────────
// Backed by the shared circuit breaker (resilience.js) under a `command.<name>`
// key, so there's one quarantine store for the whole bot instead of a separate
// one per subsystem. Commands quarantine on the first unknown error (threshold
// 1), a crashing command shouldn't get three tries before it's locked.
const QUARANTINE_THRESHOLD = 1;
const quarantineKey = (name) => `command.${name}`;

// ─── Lazy imports, avoid circular deps at load time ─────────────────────────
let _isStaff          = null;
let _isRealOwner       = null;
let _isBotOwner        = null;
let _checkAccess      = null;
let _getPrefix        = null;
let _invalidateGuild  = null;
let _isChannelAllowed = null;
let _reportError      = null;
let _getTag           = null;
let _tagPayload       = null;
let _recordCommand    = null;
let _isEconomyReleased = null;
let _isEconomyAdmin    = null;
let _ecoComingSoonMsg  = null;
let _isShadowBanned    = null;

async function isShadowBanned(guildId, userId) {
  if (!_isShadowBanned) {
    const mod = await import('./shadowBan.js').catch(() => null);
    _isShadowBanned = mod?.isShadowBanned ?? (() => false);
  }
  return _isShadowBanned(guildId, userId);
}

async function loadStaffSystem() {
  if (!_isStaff) {
    const mod = await import('./staffSystem.js').catch(() => null);
    _isStaff     = mod?.isStaff     ?? (async () => false);
    _isRealOwner = mod?.isRealOwner ?? (async () => false);
    _isBotOwner  = mod?.isBotOwner  ?? (() => false);
  }
}

async function loadEconomyGate() {
  if (!_isEconomyReleased) {
    const mod = await import('./economy/economyAdmins.js').catch(() => null);
    // Same fail-closed convention as loadStaffSystem() above: if the module
    // can't load, default to the SAFE/restrictive answer (not released,
    // nobody's an economy admin), not the permissive one, an unreleased
    // feature staying gated on a load failure is the right failure mode,
    // not it opening up to everyone.
    _isEconomyReleased = mod?.isEconomyReleased ?? (() => false);
    _isEconomyAdmin     = mod?.isEconomyAdmin    ?? (() => false);
    _ecoComingSoonMsg   = mod?.ECONOMY_COMING_SOON_MESSAGE ?? 'The economy system isn\'t available yet.';
  }
}

// ECONOMY-BETA: the beta test module (missing in the release build, where
// this stays null and nobody gets beta access). Remove at launch.
let _ecoBeta = null;
import('./economy/betaTest.js').then(m => { _ecoBeta = m; }).catch(() => {});
const ecoBeta = () => _ecoBeta;

// The per-server cooldown setting (handlers/guildSettings.js).
let _cooldownSettings = null;
async function loadCooldownSettings() {
  _cooldownSettings ??= await import('./guildSettings.js').catch(() => ({ COOLDOWN_MIN_S: 3, COOLDOWN_MAX_S: 10, getCommandCooldown: () => 3 }));
  return _cooldownSettings;
}

// Server owner, Administrator or Manage Messages skip a server's extra
// cooldown. Remembered for a minute so a busy member costs one lookup.
const _cooldownBypass = new Map();
async function bypassesServerCooldown(client, guildId, userId) {
  const key = `${guildId}:${userId}`;
  const hit = _cooldownBypass.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.ok;
  await loadStaffSystem();
  let ok = await _isRealOwner(guildId, userId);
  if (!ok) {
    const [{ getMemberPermissionBitsLive }, { Permissions }] = await Promise.all([import('./staffSystem.js'), import('../config/guildPermissions.js')]);
    const bits = await getMemberPermissionBitsLive(client, guildId, userId);
    ok = (bits & (Permissions.ADMINISTRATOR | Permissions.MANAGE_MESSAGES)) !== 0n;
  }
  _cooldownBypass.set(key, { ok, at: Date.now() });
  if (_cooldownBypass.size > 5000) _cooldownBypass.delete(_cooldownBypass.keys().next().value);
  return ok;
}

// Spam check before a command or tag runs. Staff exemption uses the same
// rule as the cooldown bypass above. Fails open if the module won't load.
let _spam = null;
async function spamBlocked(client, message, guildId, userId, commandName, prefix) {
  _spam ??= await import('./commandSpam.js').catch(() => ({ checkSpam: async () => false }));
  await loadStaffSystem();
  return _spam.checkSpam({
    client, message, guildId, userId, commandName, prefix,
    isBotOwner: _isBotOwner(userId),
    isExemptStaff: () => bypassesServerCooldown(client, guildId, userId),
  });
}

async function isStaff(client, guildId, userId) {
  await loadStaffSystem();
  return _isStaff(client, guildId, userId);
}

async function isOwnerOrBotOwner(guildId, userId) {
  await loadStaffSystem();
  return (await _isRealOwner(guildId, userId)) || _isBotOwner(userId);
}

// Live REST-based Administrator check, doesn't depend on the member/role
// cache (the bot runs with intents: 0, so that cache is often empty), used
// so the resetprefix recovery command also works for guild admins, not just
// the real owner or bot owner.
let _hasPermissionLiveDirect = null;
async function isGuildAdminLive(client, guildId, userId) {
  if (!_hasPermissionLiveDirect) {
    const mod = await import('./commandPermissions.js').catch(() => null);
    _hasPermissionLiveDirect = mod?.hasPermissionLive ?? (async () => false);
  }
  return _hasPermissionLiveDirect(client, guildId, userId, Permissions.ADMINISTRATOR);
}

let _hasPermissionLive = null;
let _hasRoleLive       = null;

async function checkCommandAccess(guildId, userId, commandName, defaultPermission) {
  if (!_checkAccess) {
    const mod   = await import('./commandPermissions.js').catch(() => null);
    _checkAccess     = mod?.checkCommandAccess ?? (() => ({ allowed: true, reason: null }));
    _hasPermissionLive = mod?.hasPermissionLive ?? (async () => false);
    _hasRoleLive       = mod?.hasRoleLive ?? (async () => false);
  }
  return _checkAccess(guildId, userId, commandName, defaultPermission);
}

async function getPrefix(guildId) {
  if (!_getPrefix) {
    const mod  = await import('./guildSettings.js').catch(() => null);
    _getPrefix = mod?.getPrefix ?? (() => process.env.PREFIX ?? 'b!');
  }
  return _getPrefix(guildId);
}

async function invalidateGuildPrefix(guildId) {
  if (!_invalidateGuild) {
    const mod       = await import('./guildSettings.js').catch(() => null);
    _invalidateGuild = mod?.invalidateGuild ?? (() => {});
  }
  return _invalidateGuild(guildId);
}

// A thread inside a bot channel counts as that bot channel.
async function isChannelAllowed(guildId, channelId, client = null) {
  if (!_isChannelAllowed) {
    const mod        = await import('./channelRestrictions.js').catch(() => null);
    _isChannelAllowed = mod?.isChannelAllowed ?? (() => true);
  }
  return channelScope(client, channelId).some(id => _isChannelAllowed(guildId, id));
}

async function reportError(category, payload) {
  if (!_reportError) {
    const mod    = await import('./errorReporter.js').catch(() => null);
    _reportError = mod?.reportError ?? (() => {});
  }
  return _reportError(category, payload);
}

// command.category is the commands/<category>/ folder name (set by
// commandLoader.js), used as the human-readable label on error reports.
function categoryLabel(command) {
  const raw = command?.category || 'general';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// ─── DM commands ──────────────────────────────────────────────────────────────
// Everything below (permission checks, per-guild prefix, channel restrictions,
// aliases, tags) assumes a real guild and would either throw or silently
// misbehave with a null guildId. Rather than opening that whole pipeline up to
// DMs, only a small allowlist of guild-independent commands get their own
// minimal path here.
const DM_ALLOWED_COMMANDS = new Set(['remind']);

async function handleDMMessage(client, message) {
  const prefix  = process.env.PREFIX ?? 'b!';
  const content = message.content;
  if (!content.startsWith(prefix)) return;

  const withoutPrefix = content.slice(prefix.length).trim();
  if (!withoutPrefix) return;

  const parts   = withoutPrefix.split(/\s+/);
  const rawName = parts[0].toLowerCase();
  const args    = parts.slice(1);

  const command = client.commands.get(rawName);
  if (!command || !DM_ALLOWED_COMMANDS.has(command.name)) return;

  try {
    await command.execute({ message, args, prefix, client, invokedName: rawName });
  } catch (err) {
    logger.warn(`[CMD] DM command error in ${command.name}:`, err.message);
    await safeReply(message, {
      embeds: [Embed.danger('Something went wrong running that command.').toJSON()],
    });
  }
}

// ─── Main message handler, called from messageCreate.js ─────────────────────
export async function handleMessage(client, message) {
  if (message.author?.bot)       return;
  if (!message.content?.trim())  return;

  if (!message.guildId) {
    await handleDMMessage(client, message);
    return;
  }

  const guildId  = message.guildId;
  const userId   = message.author.id;
  const content  = message.content;

  // ── Special recovery: bloo!resetprefix ───────────────────────────────────
  // Fixed trigger word, deliberately not affected by the guild's configured
  // prefix, so it still works if that prefix gets corrupted (see the
  // dashboard settings fallback bug this recovers from). Guild admins can
  // use it too, not just the real owner or bot owner.
  if (content.trim().toLowerCase() === 'bloo!resetprefix') {
    if ((await isOwnerOrBotOwner(guildId, userId)) || (await isGuildAdminLive(client, guildId, userId))) {
      try {
        db.prepare(`UPDATE guild_settings SET prefix = 'b!', updated_at = unixepoch() WHERE guild_id = ?`)
          .run(guildId);
        await invalidateGuildPrefix(guildId);
        await message.reply({ embeds: [Embed.success('Prefix reset to `b!`').toJSON()] });
      } catch { /* best effort */ }
    }
    return;
  }

  // ── Resolve prefix ────────────────────────────────────────────────────────
  const prefix = await getPrefix(guildId);

  if (!content.startsWith(prefix)) return;

  // ── Parse command name and args ───────────────────────────────────────────
  const withoutPrefix = content.slice(prefix.length).trim();
  if (!withoutPrefix) return;

  const parts       = withoutPrefix.split(/\s+/);
  const rawName     = parts[0].toLowerCase();
  const args        = parts.slice(1);

  if (!rawName) return;

  // ── Shadow ban ────────────────────────────────────────────────────────────
  // Deliberately ahead of every numbered gate below and the tag fallback,
  // no reply, no denial embed, just delete the trigger message and stop,
  // identical to what happens after any command that runs successfully
  // (see the Execute block's own safeDelete at the bottom of this
  // function), so there's nothing visibly different for the user to notice.
  if (await isShadowBanned(guildId, userId)) {
    await safeDelete(message);
    return;
  }

  // invokedName is the built-in name or alias that picked the command, so
  // commands like mute/unmute or role/takerole can tell which was typed. A
  // server alias passes on its target (an alias of "unmute" still unmutes).
  let invokedName = rawName;
  const command = client.commands.get(rawName) ?? await (async () => {
    // Check guild aliases before giving up on unknown commands
    try {
      const { resolveAlias } = await import('./aliasSystem.js');
      const target = resolveAlias(guildId, rawName);
      if (target) { invokedName = target.toLowerCase(); return client.commands.get(target) ?? null; }
    } catch { /* aliasSystem not available */ }
    return null;
  })();
  if (!command) {
    // Tag fallback, only fires when prefix was used and no real command matched
    if (!_getTag) {
      const mod = await import('./customCommands.js').catch(() => null);
      _getTag = mod?.getTag ?? (() => null);
      _tagPayload = mod?.tagPayload ?? null;
    }
    const tag = _getTag(guildId, rawName);
    if (!tag) return;
    await applyReplyPing(message, guildId, null);
    if (await spamBlocked(client, message, guildId, userId, rawName, prefix)) { await tidyCommandMessage(message, guildId, null); return; }

    // Respect channel restriction for non-staff
    const tagIsStaff = await isStaff(client, guildId, userId);
    if (!tagIsStaff) {
      const allowed = await isChannelAllowed(guildId, message.channelId, client);
      if (!allowed) { await safeDelete(message); return; }
    }

    try {
      await applyReplyPing(message, guildId, command);
      // Anyone can trigger a tag, so a tag containing @everyone or a role
      // mention must not let any member mass-ping through the bot
      // (tagPayload only lets user mentions through). Random tags pick one
      // entry each time; an image link is shown as a picture.
      await message.reply(_tagPayload
        ? _tagPayload(tag, { userId, username: message.author?.username, channelId: message.channelId })
        : { content: tag.response, allowedMentions: { parse: ['users'] } });
      await tidyCommandMessage(message, guildId, null);
    } catch { /* non-fatal */ }
    return;
  }

  // ── Beta: testers only, invisible to everyone else ─────────────────────────
  if (command.beta) {
    const { isBetaTester } = await import('./betaTesters.js');
    if (!await isBetaTester(userId) && !betaCommandOpen(userId, command.name)) return; // dev-exempt: was `if (!await isBetaTester(userId)) return;`
  }

  // ── Economy not available: stop before anything can reply ─────────────────
  // Ahead of every gate below, so an economy command (or alias) that isn't
  // available here gets no reply, no cooldown warning, no spam count and no
  // deleted message. With a prefix like "b", ordinary chat ("bah nice") can
  // match an economy alias ("ah"), and nobody asked about the economy.
  // Not available means: not released and this person isn't a bot owner, eco
  // admin or beta tester; or, for player commands, the server has it off or
  // has no economy channel. Admin economy commands still work anywhere.
  if (command.category === 'economy') {
    await loadEconomyGate();
    if (!_isEconomyReleased() && !_isEconomyAdmin(userId) && !await ecoBeta()?.hasBetaAccess(userId)) return; // ECONOMY-BETA: drop the hasBetaAccess part at launch
    if (!command.requiredPermission) {
      const { economyChannelBlock } = await import('./economy/channels.js');
      if (economyChannelBlock(message, prefix)?.silent) return;
    }
  }

  // ── Gate 0: Quarantine ────────────────────────────────────────────────────
  // Answers from here on (denials included) are replies or plain messages
  // depending on whether this message will be deleted (applyReplyPing).
  await applyReplyPing(message, guildId, command);
  // Command spam across different commands (handlers/commandSpam.js).
  if (await spamBlocked(client, message, guildId, userId, command.name, prefix)) { await tidyCommandMessage(message, guildId, command); return; }

  // Every answered command (it ran, or Bloo said why it couldn't: switched
  // off, no permission, cooldown, a crash) tidies its message the same way,
  // by the server's keep/delete setting for that group (b!cmdsettings).
  // Before 2026-11-25 only commands that ran did, so a refused one stayed.
  // Always deleted, whatever the setting: shadowbanned users, channels where
  // commands aren't allowed, commands a server disabled, economy commands in
  // the wrong channel, and b!confess (its message would name the author).
  if (command.quarantined) {
    await safeReply(message, {
      embeds: [Embed.denied('This command is temporarily disabled while an issue is investigated.').toJSON()],
    });
    await tidyCommandMessage(message, guildId, command);
    return;
  }

  // ── Gate 1: Channel restriction ───────────────────────────────────────────
  const staff = await isStaff(client, guildId, userId);

  if (!staff) {
    const allowed = await isChannelAllowed(guildId, message.channelId, client);
    if (!allowed) {
      await safeDelete(message);
      return;
    }
  }

  // ── Gate 2: Per-guild command access (permission/role + disable check) ────
  // Runs for every command, including ones open to everyone by default:
  // `!permissions disable|role|permission` on those used to save and report
  // success but never apply. checkCommandAccess returns plain "allowed" for
  // a null default with no override, so public commands are unaffected.
  {
    const access = await checkCommandAccess(guildId, userId, command.name, command.requiredPermission ?? null);

    if (!access.allowed) {
      if (access.reason) {
        await safeReply(message, { content: access.reason });
        await tidyCommandMessage(message, guildId, command);
      } else if (access.disabled) {
        await safeDelete(message);
      } else {
        await safeReply(message, {
          embeds: [Embed.denied('You do not have the Fluxer permissions required for this command.').toJSON()],
        });
        await tidyCommandMessage(message, guildId, command);
      }
      return;
    }

    // Fails secure, any fetch failure or missing data results in denial.
    // internalAccess commands (ticket, tag, ...) resolve permission per
    // subcommand themselves with the same override, so only the disabled
    // check above applies here; otherwise an override meant for their staff
    // subcommands would also lock out the public ones (e.g. !ticket close).
    let permitted = true;
    if (command.internalAccess)    permitted = true;
    else if (access.requiredRole)  permitted = await _hasRoleLive(client, guildId, userId, access.requiredRole);
    else if (access.requiredPermission) permitted = await _hasPermissionLive(client, guildId, userId, access.requiredPermission);

    if (!permitted) {
      await safeReply(message, { embeds: [Embed.denied('You do not have the Fluxer permissions required for this command.').toJSON()] });
      await tidyCommandMessage(message, guildId, command);
      return;
    }
  }

  // ── Gate 3: Cooldown ──────────────────────────────────────────────────────
  // Per person, per command. Bot owners never wait. Everyone else waits at
  // least COOLDOWN_MIN_S (the hard limit), or the command's own cooldown if
  // that's longer. A server can raise the wait up to COOLDOWN_MAX_S with
  // b!cooldown; the server owner and members with Administrator or Manage
  // Messages skip that extra part, but never the hard limit.
  await loadStaffSystem();
  if (!_isBotOwner(userId) && !isExempt(userId, 'commands')) { // dev-exempt: was `if (!_isBotOwner(userId))`
    const cd      = await loadCooldownSettings();
    const ownS    = Math.max(command.cooldown ?? cd.COOLDOWN_MIN_S, cd.COOLDOWN_MIN_S);
    const serverS = cd.getCommandCooldown(guildId);
    if (!cooldowns.has(command.name)) cooldowns.set(command.name, new Map());
    const lastUses = cooldowns.get(command.name);
    const now      = Date.now();
    const elapsed  = now - (lastUses.get(userId) ?? 0);

    // The permission lookup only happens inside the server's extra window.
    let waitS = 0;
    if (elapsed < ownS * 1000) waitS = ownS;
    else if (serverS > ownS && elapsed < serverS * 1000 && !await bypassesServerCooldown(client, guildId, userId)) waitS = serverS;

    if (waitS) {
      const remaining = ((waitS * 1000 - elapsed) / 1000).toFixed(1);
      await safeReply(message, {
        embeds: [Embed.warning(
          `Please wait **${remaining}s** before using \`${prefix}${command.name}\` again.`
        ).toJSON()],
      });
      await tidyCommandMessage(message, guildId, command);
      return;
    }

    lastUses.set(userId, now);

    // Clean up entries past any possible wait now and then.
    if (Math.random() < 0.05) {
      const keep = Math.max(ownS, cd.COOLDOWN_MAX_S) * 1000;
      for (const [uid, at] of lastUses) {
        if (now - at > keep) lastUses.delete(uid);
      }
    }
  }

  // ── Gate 4: Economy release ───────────────────────────────────────────────
  // Every command under commands/economy/ is stamped with category 'economy'
  // by the loader, so this one check covers the whole subsystem instead of
  // needing a guard duplicated into 40+ individual command files (the
  // pattern handlers/economy/disabledSubsystems.js's DISABLED_MESSAGE uses
  // for auction/org, which doesn't scale past a couple of files). Bot
  // owners and the narrower eco_admins whitelist always pass through
  // regardless of release state, that's how they keep building/testing it.
  // Availability was checked before Gate 0 (silent). What's left: the economy
  // is on here but this is the wrong channel, so point to the right one.
  if (command.category === 'economy') {
    if (!command.requiredPermission) {
      const { economyChannelBlock } = await import('./economy/channels.js');
      const block = economyChannelBlock(message, prefix);
      if (block) {
        let reply = null;
        try { reply = await message.reply({ embeds: [Embed.info(block.text).toJSON()] }); } catch { /* best effort */ }
        if (block.redirect) {
          // Keep the wrong channel tidy: drop the attempt and the pointer.
          await safeDelete(message);
          if (reply?.delete) setTimeout(() => reply.delete().catch(() => {}), 8000);
        }
        return;
      }
    }
  }

  // ── Gate 5: Channels from other servers ───────────────────────────────────
  // A channel argument pointing at another server would let staff here post
  // into, read from, or configure that server's channels through the bot.
  // Exempt: commands that deliberately reference other servers
  // (allowForeignChannels) and the bot owner.
  await loadStaffSystem();
  if (!command.allowForeignChannels && !_isBotOwner(userId) && await findForeignChannelArg(client, guildId, args)) {
    await safeReply(message, { embeds: [Embed.denied('That channel is not in this server.').toJSON()] });
    await tidyCommandMessage(message, guildId, command);
    return;
  }

  // ── Execute ───────────────────────────────────────────────────────────────
  _recordCommand ??= (await import('./serverInsights.js').catch(() => null))?.recordCommand ?? (() => {});
  _recordCommand(guildId, command.name);
  // ECONOMY-BETA: while the beta is open, log every economy command. Remove at launch.
  const betaLog = command.category === 'economy' && ecoBeta()?.betaOpen()
    ? { userId, guildId, channelId: message.channel?.id ?? message.channelId, command: command.name, args, started: Date.now() }
    : null;
  try {
    await applyReplyPing(message, guildId, command);
    await command.execute({ message, args, prefix, client, invokedName });
    if (betaLog) ecoBeta().logCommand({ ...betaLog, outcome: 'ok', ms: Date.now() - betaLog.started });
    // Badges, contracts and quest news from what the command just did.
    if (command.category === 'economy') {
      import('./economy/progress/followUp.js').then(m => m.scheduleEcoFollowUp(message)).catch(() => {});
    }
    await tidyCommandMessage(message, guildId, command);
  } catch (err) {
    if (betaLog) ecoBeta().logCommand({ ...betaLog, outcome: 'error', error: err?.message ?? err, ms: Date.now() - betaLog.started });
    await handleCommandError(message, command, prefix, err);
    await tidyCommandMessage(message, guildId, command);
  }
}

// ─── Error handling ───────────────────────────────────────────────────────────
// Failures that are facts about the server or Fluxer (a missing permission, a
// deleted role, a rate limit, Fluxer being down, input Fluxer refused) say
// what happened and what would fix it, and never quarantine: the threshold is
// 1, so any of them used to switch the command off in every server. Only a
// real bug quarantines, and it gets a reference (ER-XXXXXX) that's in the
// reply, the log line and the error report, so a screenshot leads to the
// full error.
async function handleCommandError(message, command, prefix, err) {
  const errMsg = err?.message ?? String(err);
  const d = describeFluxerError(err);
  const where = err?.path ? ` (${String(err.method ?? '').toUpperCase()} ${routeOf(err.path)})` : '';

  // The command message was deleted mid-command and even the channel
  // fallback failed. Nothing is wrong with the command.
  if (isGoneMessageError(err)) {
    logger.info(`[CMD] ${command.name}: the command message was deleted before Bloo could reply.`);
    return;
  }

  // Bloo is missing a permission, or its role is too low. Said where the
  // command was used; if Bloo can't post there either, by DM.
  if (d.kind === 'permission') {
    logger.warn(`[CMD] ${command.name}: ${d.message}${where}`);
    const sent = await safeReply(message, { embeds: [Embed.warning(d.message, 'Bloo is missing a permission').toJSON()] });
    if (!sent) {
      await safeDM(message, {
        embeds: [Embed.warning(`${d.message}\n-# From \`${prefix}${command.name}\` in **${message.guild?.name ?? 'a server'}**. Bloo couldn't reply in that channel either.`, 'Bloo is missing a permission').toJSON()],
      });
    }
    return;
  }

  // Fluxer refused what was sent, or what it acted on is gone.
  if (d.kind === 'input' || d.kind === 'missing') {
    logger.warn(`[CMD] ${command.name}: ${d.message}${where} ${isFormError(err) ? JSON.stringify(formErrors(err)).slice(0, 300) : ''}`.trimEnd());
    await safeReply(message, {
      embeds: [Embed.warning(`${d.message}\n-# Check the command and try again: \`${prefix}help ${command.name}\`.`).toJSON()],
    });
    return;
  }

  // Rate limited, or Fluxer is down or unreachable: try again later.
  if (d.kind === 'rate_limited' || d.kind === 'unavailable') {
    logger.warn(`[CMD] ${command.name}: ${d.kind}: ${errMsg}${where}`);
    await safeReply(message, { embeds: [Embed.warning(d.message).toJSON()] });
    return;
  }

  // Bloo's own checks throw plain errors like these.
  if (d.kind === 'unknown' && (errMsg.includes('You don\'t have') || errMsg.includes('Missing Permissions') || err?.code === 'MISSING_PERMISSIONS')) {
    logger.warn(`[CMD] Permission error in ${command.name}:`, errMsg);
    await safeReply(message, { embeds: [Embed.warning(errMsg).toJSON()] });
    return;
  }

  // Gateway hiccups that don't come with a status.
  const low = errMsg.toLowerCase();
  if (d.kind === 'unknown' && (low.includes('gateway') || low.includes('timeout') || low.includes('econnreset') || err?.code === 'ETIMEDOUT')) {
    logger.warn(`[CMD] Transient error in ${command.name}:`, errMsg);
    await safeReply(message, { embeds: [Embed.warning('Fluxer didn\'t answer in time. Try again in a moment.').toJSON()] });
    return;
  }

  const ref = errorRef();

  // Fluxer refused Bloo's own token: every command would fail the same way,
  // so switching this one off wouldn't help.
  if (d.kind === 'auth') {
    logger.error(`[CMD] ${command.name} (${ref}): Fluxer refused Bloo's token${where}:`, err);
    await reportError(categoryLabel(command), { title: `Fluxer refused Bloo's token (${ref})`, command: command.name, guildId: message.guildId, userId: message.author?.id, error: err });
    await safeReply(message, { embeds: [Embed.danger(`${d.message}\n-# Reference: \`${ref}\``).toJSON()] });
    return;
  }

  // A real bug: quarantine the command.
  logger.error(`[CMD] Unhandled error in ${command.name} (${ref}):`, err);

  resilience.recordFailure(quarantineKey(command.name), err, {
    threshold: QUARANTINE_THRESHOLD,
    onQuarantine: () => {
      command.quarantined = true;
    },
  });

  await reportError(categoryLabel(command), {
    title:   `Command quarantined: ${command.name} (${ref})`,
    command: command.name,
    guildId: message.guildId,
    userId:  message.author?.id,
    error:   err,
  });

  await safeReply(message, {
    embeds: [Embed.danger(
      `Something went wrong inside \`${prefix}${command.name}\`, so it's switched off for now and the error has been reported.\n-# Reference: \`${ref}\`. Include it if you mention this to the Bloo team.`
    ).toJSON()],
  });
}

// ─── Quarantine management ────────────────────────────────────────────────────
export function getQuarantined(commandName) {
  if (!resilience.isQuarantined(quarantineKey(commandName))) return null;
  const [entry] = resilience.listQuarantined().filter(e => e.key === quarantineKey(commandName));
  if (!entry) return null;
  return {
    error:    entry.error,
    stack:    entry.stack,
    lockedAt: entry.lockedAt,
  };
}

export function releaseQuarantine(client, commandName) {
  const released = resilience.releaseQuarantine(quarantineKey(commandName));
  if (!released) return false;

  const command = client.commands.get(commandName);
  if (command) command.quarantined = false;

  return true;
}

export function listQuarantined() {
  return resilience.listQuarantined()
    .filter(entry => entry.key.startsWith('command.'))
    .map(entry => ({
      name:     entry.key.slice('command.'.length),
      error:    entry.error,
      stack:    entry.stack,
      lockedAt: entry.lockedAt,
    }));
}

// ─── Safe message helpers ─────────────────────────────────────────────────────
// True when the reply went out.
async function safeReply(message, payload) {
  try { await message.reply(payload); return true; } catch { return false; }
}

async function safeDelete(message) {
  try { await message.delete(); } catch { /* best effort, message may already be gone */ }
}

// ─── Command message settings (handlers/guildSettings.js) ─────────────────────
// Loaded lazily, like the cooldown settings above.
let _cmdMsgSettings = null;
const cmdMessageSettings = async () => (_cmdMsgSettings ??= await import('./guildSettings.js').catch(() => null));

// After a command (or tag) ran: delete the message it was typed in, unless
// the server keeps that group's messages. command = null for a tag.
async function tidyCommandMessage(message, guildId, command) {
  const mod = await cmdMessageSettings();
  if (mod?.shouldDeleteCommandMessage && !mod.shouldDeleteCommandMessage(guildId, command)) return;
  await safeDelete(message);
}

// The command message was deleted (by its author, another bot, a mod) before
// Bloo replied. Fluxer answers "Message wasn't found" / Unknown Message.
export const isGoneMessageError = err => /message wasn'?t found|unknown message/i.test(String(err?.message ?? err ?? ''))
  || err?.code === 10008 || err?.code === 'UNKNOWN_MESSAGE';

// Replies to a deleted command message go to its channel instead, so the
// person still sees the answer and the command doesn't count as crashed.
function replyEvenIfGone(message) {
  if (message.__replyFallback) return;
  message.__replyFallback = true;
  const reply = message.reply.bind(message);
  message.reply = async opts => {
    try { return await reply(opts); } catch (err) {
      if (!isGoneMessageError(err)) throw err;
      const payload = typeof opts === 'string' ? { content: opts } : { ...opts };
      delete payload.messageReference; delete payload.message_reference;
      const channel = message.channel ?? await message.client?.channels?.fetch?.(message.channelId).catch(() => null);
      if (channel?.send) return channel.send(payload);
      throw err;
    }
  };
}

// How Bloo answers this command message, set up once before anything can
// answer it (denials and cooldowns included). Answers are always replies,
// so it's clear who they're for, even when the server's setting deletes the
// command message afterwards. (Sending them as plain messages when the
// command was going to be deleted was tried on 2026-11-25 and reverted the
// same day: the answer then looked unprompted.) A reply to a message
// already gone falls back to the channel (replyEvenIfGone). With reply
// pings off, the reply doesn't notify its author.
async function applyReplyPing(message, guildId, command = null) {
  if (message.__repliesPrepared) return;
  message.__repliesPrepared = true;
  replyEvenIfGone(message);
  const mod = await cmdMessageSettings();
  if (!mod?.getCommandMessageSettings || mod.getCommandMessageSettings(guildId).replyPing) return;
  const reply = message.reply.bind(message);
  message.reply = opts => reply(typeof opts === 'string'
    ? { content: opts, allowedMentions: { repliedUser: false } }
    : { ...opts, allowedMentions: { ...(opts?.allowedMentions ?? {}), repliedUser: false } });
}

async function safeDM(message, payload) {
  try {
    const dm = await message.author?.createDM?.().catch(() => null);
    if (dm) await dm.send(payload);
  } catch { /* user may have DMs closed */ }
}
