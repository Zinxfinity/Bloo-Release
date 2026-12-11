// ─── Anti-raid, public API ─────────────────────────────────────────────────────
// Re-exports the split modules in this folder. handleJoin is the orchestrator
// called from events/guild/memberJoin.js: it decides web-verify vs DM-captcha
// based on guild config and delegates to the matching module.

import './schema.js'; // runs table creation + migrations on first import
import { getAntiRaidConfig } from './config.js';
import { sendWebVerify } from './webVerify.js';
import { sendDmCaptcha } from './captcha.js';
import { stmts } from './schema.js';
import { logAction } from '../modLog.js';
import logger from '../../utils/logger.js';
import db from '../../db.js';
import { giveHeldAutorole } from '../autoroleGate.js';

export { getAntiRaidConfig, setAntiRaidField } from './config.js';
export { createVerifyToken, consumeVerifyToken } from './webVerify.js';
export { handleDmResponse } from './captcha.js';
export {
  postVerifyPanel, restoreVerifyPanels,
  registerVerifyMessage, unregisterVerifyMessage, getVerifyMessageGuildId,
  isVerifyMessagePersistent, startPanelRepostPoller,
} from './panel.js';

// Shared by handleJoin (below) and reactionAdd.js's react-to-verify branch,
// so both paths apply the exact same "already verified" skip and
// web-vs-dm dispatch instead of duplicating the logic.
export async function sendVerification(client, guildId, userId, member, config) {
  // captcha_enabled, not enabled, is the real "is verification on" switch
  // everywhere else in this subsystem: panel.js and !verify both gate on
  // it. enabled is a second, separately-toggled column the dashboard's
  // "Raid Mode" card writes, unrelated in the UI's own copy to whether
  // captcha DMs go out, so gating sends on it left every guild configured
  // purely through the (correctly labeled) Captcha Verification card
  // completely inert with no error anywhere.
  // Each skip says why when DEBUG=true, so "the captcha never came" can be
  // traced from the log instead of guessed at.
  // Not logged: most servers never turn captcha on, so this fired on nearly
  // every join anywhere and buried the lines that matter.
  if (!config?.captcha_enabled) return { sent: false, reason: 'off' };
  if (!config.verified_role_id) { logger.debug(`[ANTIRAID] No captcha for ${userId} in ${guildId}: no verified role set`); return { sent: false, reason: 'no-role' }; }

  // Skip if already verified (rejoin with role persist, or re-reacting on
  // the standing panel), avoids spamming a fresh token/DM captcha session
  // on every click.
  const hasRole = member?.roles?.has?.(config.verified_role_id)
               ?? member?.roles?.includes?.(config.verified_role_id)
               ?? false;
  if (hasRole) { logger.debug(`[ANTIRAID] No captcha for ${userId} in ${guildId}: already has the verified role`); return { sent: false, reason: 'verified' }; }
  logger.debug(`[ANTIRAID] Sending ${config.verify_mode ?? 'web'} verification to ${userId} in ${guildId}`);

  // verify_mode, not the older `mode` column, is what !antiraid mode
  // actually writes and what the config panel / !verify command already
  // display as the current setting (config.js, verify.js). `mode` is
  // permanently stuck at its 'dm' default since nothing ever writes it,
  // this was silently ignoring every guild's configured web-verify choice.
  // 'dm', 'channel' (DMs closed, posted in the verify channel) or 'none'.
  const via = (config.verify_mode ?? 'web') === 'web'
    ? await sendWebVerify(client, member, guildId, userId, config)
    : await sendDmCaptcha(client, member, guildId, userId, config);
  return via === 'none' ? { sent: false, reason: 'undeliverable' } : { sent: true, via };
}

// ─── Staff re-send ───────────────────────────────────────────────────────────
// b!verify resend @user and the dashboard's Resend button. A fresh link or
// code replaces the old one (they expire after 10 minutes). Once a minute per
// member at most, so staff can't flood someone's DMs.
const RESEND_COOLDOWN_MS = 60_000;
const _lastResend = new Map(); // `${guildId}:${userId}` -> ms

export async function resendVerification(client, guildId, userId) {
  const key = `${guildId}:${userId}`;
  const last = _lastResend.get(key) ?? 0;
  if (Date.now() - last < RESEND_COOLDOWN_MS) {
    return { sent: false, reason: 'cooldown', retryInS: Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - last)) / 1000) };
  }
  const member = await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
  if (!member) return { sent: false, reason: 'not-member' };
  if (member.user?.bot) return { sent: false, reason: 'bot' };
  const config = getAntiRaidConfig(guildId);
  const result = await sendVerification(client, guildId, userId, member, config);
  if (result.sent || result.reason === 'undeliverable') _lastResend.set(key, Date.now());
  return { ...result, username: member.user?.username ?? null, mode: config?.verify_mode ?? 'web', channelId: config?.verify_channel_id ?? null, roleId: config?.verified_role_id ?? null };
}

// One sentence for staff, shared by the command and the dashboard.
export function describeResend(r, userId, prefix = 'b!') {
  const what = r.mode === 'dm' ? 'verification code' : 'verification link';
  switch (r.sent ? r.via : r.reason) {
    case 'dm':            return { ok: true,  text: `Sent <@${userId}> a new ${what} by DM. It works for 10 minutes.` };
    case 'channel':       return { ok: true,  text: `Couldn't DM <@${userId}> (their DMs may be closed to Bloo), so the new ${what} was posted in <#${r.channelId}>.` };
    case 'undeliverable': return { ok: false, text: r.channelId
      ? `Couldn't DM <@${userId}>, and couldn't post in <#${r.channelId}> either. Check Bloo can send messages there.`
      : `Couldn't DM <@${userId}> (their DMs may be closed to Bloo), and there's no verify channel to post it in. Set one with \`${prefix}antiraid channel #channel\`, then try again.` };
    case 'verified':      return { ok: false, text: `<@${userId}> is already verified.` };
    case 'off':           return { ok: false, text: `Captcha verification is off in this server. Turn it on with \`${prefix}antiraid on\`.` };
    case 'no-role':       return { ok: false, text: `No verified role is set, so there's nothing to verify for. Set one with \`${prefix}antiraid role @Role\`.` };
    case 'not-member':    return { ok: false, text: `<@${userId}> isn't in this server.` };
    case 'bot':           return { ok: false, text: 'Bots don\'t need verifying.' };
    case 'cooldown':      return { ok: false, text: `A new one was sent to <@${userId}> less than a minute ago. Try again in ${r.retryInS}s.` };
    default:              return { ok: false, text: 'That didn\'t work. Please try again.' };
  }
}

const DISCORD_EPOCH_MS = 1420070400000;
const accountAgeDays = (userId) => (Date.now() - (Number(BigInt(userId) >> 22n) + DISCORD_EPOCH_MS)) / 86400000;

// Raid Mode: accounts younger than min_account_age days get the configured
// action (kick/ban) on join. Returns true when the member was removed, so
// verification isn't sent to someone who's no longer in the server.
async function enforceAccountAge(client, guildId, userId, member, config) {
  if (!config?.enabled) return false;
  if (member.user?.bot) return false;
  const minDays = Number(config.min_account_age ?? 7);
  if (!(minDays > 0)) return false;
  const ageDays = accountAgeDays(userId);
  if (ageDays >= minDays) return false;

  const action = config.action === 'ban' ? 'ban' : 'kick';
  const reason = `Anti-raid: account is ${ageDays.toFixed(1)} day(s) old, minimum is ${minDays}`;

  // A punishment counter linked to Raid Mode decides instead (for example
  // kick the first time, ban if they keep coming back).
  const { reportOffence } = await import('../punishments.js');
  const ladder = await reportOffence(client, {
    guildId, userId, username: member.user?.username, member, source: 'raidmode', reason,
  }).catch(() => null);
  if (ladder?.handled) {
    const removed = ladder.results.some(r => r.removed);
    if (config.log_channel_id) {
      await client.rest.post(`/channels/${config.log_channel_id}/messages`, {
        body: { content: `🛡️ Raid Mode: <@${userId}> (${member.user?.username ?? userId}), account ${ageDays.toFixed(1)} day(s) old, went to the punishment counter${removed ? ' and was removed' : ''}.`, allowed_mentions: { parse: [] } },
      }).catch(() => {});
    }
    return removed;
  }

  // DM first, while we still share a server with them.
  try {
    const dm = await client.rest.post('/users/@me/channels', { body: { recipient_id: userId } });
    if (dm?.id) {
      await client.rest.post(`/channels/${dm.id}/messages`, {
        body: { content: `This server only accepts accounts at least ${minDays} day(s) old, so you were ${action === 'ban' ? 'banned' : 'removed'} automatically. You're welcome back once your account is old enough.` },
      });
    }
  } catch { /* DMs closed */ }

  try {
    if (action === 'ban') {
      await client.rest.put(`/guilds/${guildId}/bans/${userId}?reason=${encodeURIComponent(reason)}`, { body: { delete_message_seconds: 0 } });
    } else {
      await client.rest.delete(`/guilds/${guildId}/members/${userId}?reason=${encodeURIComponent(reason)}`);
    }
  } catch (err) {
    logger.warn(`[ANTIRAID] ${action} failed for ${userId} in ${guildId}:`, err.message);
    return false;
  }

  await logAction({
    client, guildId, action: action === 'ban' ? 'ban' : 'kick', targetId: userId,
    targetTag: member.user?.username, executorId: client.user?.id ?? 'system', reason,
  }).catch(() => {});

  if (config.log_channel_id) {
    await client.rest.post(`/channels/${config.log_channel_id}/messages`, {
      body: {
        content: `🛡️ Raid Mode ${action === 'ban' ? 'banned' : 'kicked'} <@${userId}> (${member.user?.username ?? userId}), account ${ageDays.toFixed(1)} day(s) old.`,
        allowed_mentions: { parse: [] },
      },
    }).catch(() => {});
  }
  return true;
}

// Called from memberJoin.js for every new member. Returns true when Raid Mode
// removed them, so the caller can skip welcome/autorole/role-persist.
export async function handleJoin(client, member) {
  const guildId = member.guild?.id ?? member.guildId;
  const userId  = member.user?.id  ?? member.id;
  if (!guildId || !userId) return false;

  const config = getAntiRaidConfig(guildId);
  if (await enforceAccountAge(client, guildId, userId, member, config)) return true;
  await sendVerification(client, guildId, userId, member, config);
  return false;
}

export async function manualVerify(client, guildId, userId) {
  const config = getAntiRaidConfig(guildId);
  if (!config?.verified_role_id) return false;

  try {
    await client.rest.put(
      `/guilds/${guildId}/members/${userId}/roles/${config.verified_role_id}`
    );
    stmts.deleteSession.run(userId, guildId);
    await giveHeldAutorole(client, db, guildId, userId);
    return true;
  } catch {
    return false;
  }
}
