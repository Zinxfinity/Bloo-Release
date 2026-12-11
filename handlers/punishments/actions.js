// ============================================================
//  handlers/punishments/actions.js
//
//  The actions a step can run, as routes. Each route declares what it
//  needs, the way a dashboard route lists its middleware, and the action
//  checks in checks.js enforce it before run() is called:
//
//    member      the member must still be in the server
//    permission  the Fluxer permission Bloo needs
//    hierarchy   Bloo's highest role must be above theirs
//    role        'give' or 'take': the role must be usable
//    channel     needs the channel the offence happened in
//    approval    goes through ban approval
//    budget      counts towards the server's per-minute punishment limit
//
//  run(ctx) does the work and returns { line, removed }. line is what the
//  moderator's reply and the counter's log show. Routes never re-check what
//  their needs already cover.
//
//  Bans go through ban approval with a holding timeout. The hold is its own
//  check (it needs Timeout Members and the hierarchy); when it can't be
//  given, the ban request still goes to staff and the line says why there's
//  no hold. A counter can let Raid Mode ban directly (raid_skip_approval);
//  that path needs Ban Members and the hierarchy instead of approval.
// ============================================================

import db from '../../db.js';
import { Permissions } from '../../config/guildPermissions.js';
import { actionChecks } from './checks.js';
import { formatDuration } from '../punishments.js';

const now = () => Math.floor(Date.now() / 1000);
const fill = (text, v) => String(text).replace(/\{(counter|points|reason|step)\}/g, (m, k) => String(v[k] ?? m));

// Order a step's actions run in: DM first, while Bloo still shares a server
// with them, then records and lighter actions, removals last.
export const ORDER = { dm: 0, alert: 1, note: 2, warn: 3, purge: 4, role: 5, unrole: 6, timeout: 7, kick: 8, tempban: 9, ban: 10 };

const raidDirect = ctx => ctx.source === 'raidmode' && !!ctx.counter.raid_skip_approval;

export const ACTION_ROUTES = {
  dm: {
    needs: () => ({}),
    async run(ctx) {
      return { line: await dm(ctx.client, ctx.userId, fill(ctx.action.text, ctx.vars)) ? 'DM sent' : '⚠️ DM failed (closed DMs)' };
    },
  },

  alert: {
    needs: () => ({}),
    async run(ctx) {
      const { action: a, userId, points, counter, step, reason } = ctx;
      await ctx.client.rest.post(`/channels/${a.channel_id}/messages`, {
        body: {
          content: `${a.role_id ? `<@&${a.role_id}> ` : ''}⚠️ <@${userId}> reached **${points}** on **${counter.name}** (step at ${step.points}).${reason ? `\n-# ${String(reason).slice(0, 200)}` : ''}`,
          allowed_mentions: { roles: a.role_id ? [a.role_id] : [] },
        },
      });
      return { line: `Alert in <#${a.channel_id}>` };
    },
  },

  note: {
    needs: () => ({}),
    async run(ctx) {
      const { recordAutoCase } = await import('../autoModCase.js');
      await recordAutoCase(ctx.client, ctx.guildId, ctx.user, 'note', ctx.why, ctx.label);
      return { line: 'Case recorded' };
    },
  },

  warn: {
    needs: () => ({}),
    async run(ctx) {
      const { recordAutoCase, autoWarn } = await import('../autoModCase.js');
      if (ctx.action.thresholds) {
        await autoWarn(ctx.client, ctx.guildId, ctx.user, ctx.why, ctx.label, { excludeCounterId: ctx.counter.id });
      } else {
        const { addWarning } = await import('../warnSystem.js');
        addWarning(ctx.guildId, ctx.userId, ctx.client.user.id, ctx.why);
        await recordAutoCase(ctx.client, ctx.guildId, ctx.user, 'warn', ctx.why, ctx.label);
      }
      return { line: 'Warned' };
    },
  },

  purge: {
    needs: () => ({ channel: true, permission: Permissions.MANAGE_MESSAGES }),
    async run(ctx) {
      return { line: `Deleted ${await purgeRecent(ctx.client, ctx.channelId, ctx.userId, ctx.action.minutes)} message(s)` };
    },
  },

  role: {
    needs: () => ({ member: true, permission: Permissions.MANAGE_ROLES, role: 'give', budget: true }),
    async run(ctx) {
      const { action: a } = ctx;
      if (ctx.state.member?.roles?.includes?.(a.role_id) && !a.duration_s) return { line: `Already had <@&${a.role_id}>` };
      await ctx.client.rest.put(`/guilds/${ctx.guildId}/members/${ctx.userId}/roles/${a.role_id}`, { body: {} });
      if (a.duration_s) {
        db.prepare("INSERT INTO punish_timed (guild_id, user_id, kind, role_id, ends_at) VALUES (?, ?, 'role', ?, ?)").run(ctx.guildId, ctx.userId, a.role_id, now() + a.duration_s);
      }
      return { line: `Gave <@&${a.role_id}>${a.duration_s ? ` for ${formatDuration(a.duration_s)}` : ''}` };
    },
  },

  unrole: {
    needs: () => ({ member: true, permission: Permissions.MANAGE_ROLES, role: 'take' }),
    async run(ctx) {
      const { action: a } = ctx;
      if (Array.isArray(ctx.state.member?.roles) && !ctx.state.member.roles.includes(a.role_id)) return { line: `Didn't have <@&${a.role_id}>` };
      await ctx.client.rest.delete(`/guilds/${ctx.guildId}/members/${ctx.userId}/roles/${a.role_id}`);
      return { line: `Took <@&${a.role_id}>` };
    },
  },

  timeout: {
    needs: () => ({ member: true, permission: Permissions.MODERATE_MEMBERS, hierarchy: true, budget: true }),
    async run(ctx) {
      const { recordAutoCase } = await import('../autoModCase.js');
      const changed = await timeoutFor(ctx.client, ctx.guildId, ctx.userId, ctx.action.duration_s, ctx.state.member);
      if (!changed) return { line: `Already timed out for longer than ${formatDuration(ctx.action.duration_s)}` };
      await recordAutoCase(ctx.client, ctx.guildId, ctx.user, 'timeout', ctx.why, ctx.label, [{ name: 'Duration', value: formatDuration(ctx.action.duration_s), inline: true }]);
      return { line: `Timed out ${formatDuration(ctx.action.duration_s)}` };
    },
  },

  kick: {
    needs: () => ({ member: true, permission: Permissions.KICK_MEMBERS, hierarchy: true, budget: true }),
    async run(ctx) {
      const { recordAutoCase } = await import('../autoModCase.js');
      await ctx.client.rest.delete(`/guilds/${ctx.guildId}/members/${ctx.userId}?reason=${encodeURIComponent(ctx.why)}`);
      await recordAutoCase(ctx.client, ctx.guildId, ctx.user, 'kick', ctx.why, ctx.label);
      return { line: 'Kicked', removed: true };
    },
  },

  tempban: { needs: banNeeds, run: runBan },
  ban: { needs: banNeeds, run: runBan },
};

function banNeeds(ctx) {
  // Banning someone who already left works, so membership isn't required;
  // the hierarchy check only applies while they're still here.
  return raidDirect(ctx)
    ? { permission: Permissions.BAN_MEMBERS, hierarchy: true, budget: true }
    : { approval: true, budget: true };
}

async function runBan(ctx) {
  const { action: a, client, guildId, userId, user, why, label } = ctx;
  const { createApprovalRequest, postApprovalRequest, performBanAction } = await import('../banSystem.js');
  const { recordAutoCase } = await import('../autoModCase.js');
  const kind = a.type === 'ban' ? 'ban' : 'temp';

  if (raidDirect(ctx)) {
    await performBanAction(client.rest, guildId, userId, why, kind, a.type === 'ban' ? a.delete_days : 0, a.type === 'tempban' ? a.duration_s : null);
    await recordAutoCase(client, guildId, user, a.type === 'ban' ? 'ban' : 'tempban', why, label,
      a.type === 'tempban' ? [{ name: 'Duration', value: formatDuration(a.duration_s), inline: true }] : []);
    return { line: `${a.type === 'ban' ? 'Banned' : `Tempbanned ${formatDuration(a.duration_s)}`} (Raid Mode, no approval)`, removed: true };
  }

  const approvalId = createApprovalRequest({
    guildId, targetId: userId, targetTag: user.username, executorId: client.user.id, executorTag: label, reason: why,
    deleteDays: a.type === 'ban' ? a.delete_days : 0, actionType: kind, durationS: a.type === 'tempban' ? a.duration_s : null,
  });
  await postApprovalRequest(client.rest, guildId, approvalId, { targetId: userId, targetTag: user.username, executorTag: label, reason: why });
  const what = a.type === 'ban' ? 'Ban' : `Tempban (${formatDuration(a.duration_s)})`;

  // The holding timeout is checked on its own: no hold is better than no ban request.
  const hold = await actionChecks.run({
    ...ctx, trace: ctx.trace,
    needs: { member: true, permission: Permissions.MODERATE_MEMBERS, hierarchy: true },
  });
  if (!hold.ok) return { line: `${what} sent for approval (#${approvalId}), no holding timeout: ${hold.why}` };
  await timeoutFor(client, guildId, userId, a.hold_s, ctx.state.member);
  db.prepare("INSERT INTO punish_timed (guild_id, user_id, kind, approval_id, ends_at) VALUES (?, ?, 'hold', ?, ?)").run(guildId, userId, approvalId, now() + a.hold_s);
  return { line: `${what} sent for approval (#${approvalId}), timed out ${formatDuration(a.hold_s)} meanwhile` };
}

// ── Helpers ────────────────────────────────────────────────────
export async function dm(client, userId, content) {
  try {
    const ch = await client.rest.post('/users/@me/channels', { body: { recipient_id: userId } });
    if (ch?.id) await client.rest.post(`/channels/${ch.id}/messages`, { body: { content: content.slice(0, 2000) } });
    return true;
  } catch { return false; }
}

// A timeout never shortens one that's already longer. Returns false when
// the one they have already runs past this.
export async function timeoutFor(client, guildId, userId, durationS, member = null) {
  let current = 0;
  const m = member ?? await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
  if (m?.communication_disabled_until) current = Date.parse(m.communication_disabled_until) || 0;
  const until = Date.now() + durationS * 1000;
  if (current >= until) return false;
  await client.rest.patch(`/guilds/${guildId}/members/${userId}`, { body: { communication_disabled_until: new Date(until).toISOString() } });
  if (m) m.communication_disabled_until = new Date(until).toISOString();
  return true;
}

async function purgeRecent(client, channelId, userId, minutes) {
  const since = Date.now() - minutes * 60_000;
  const batch = await client.rest.get(`/channels/${channelId}/messages?limit=100`).catch(() => []);
  const ids = (Array.isArray(batch) ? batch : [])
    .filter(m => m?.author?.id === userId && Date.parse(m.timestamp) >= since)
    .map(m => m.id);
  if (!ids.length) return 0;
  if (ids.length === 1) { await client.rest.delete(`/channels/${channelId}/messages/${ids[0]}`).catch(() => {}); return 1; }
  await client.rest.post(`/channels/${channelId}/messages/bulk-delete`, { body: { messages: ids } });
  return ids.length;
}
