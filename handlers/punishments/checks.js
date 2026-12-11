// ============================================================
//  handlers/punishments/checks.js
//
//  Every check the punishment system makes, as middleware for the three
//  pipelines (pipeline.js). Order matters: cheap checks run first, and a
//  check that calls Fluxer only runs once the cheaper ones have passed.
//
//  offence  (once per reported offence)
//    input      real IDs and a source the system knows
//    server     the server isn't on Bloo's blocklist
//    self       never Bloo itself
//    bots       automatic sources skip bots (a moderator can still count one)
//    staff      staff and the server owner are never punished
//
//  counter  (once per counter the offence is routed to)
//    enabled    the counter is switched on
//    open       the system is released, or this is a test server, or a bot
//               owner made the counter
//    exempt     the member's roles and the channel (or a thread's parent)
//               aren't exempt
//    burst      one offence per BURST_MS on a counter (moderators exempt)
//
//  action  (once per action, before it runs; actions.js says which apply)
//    member     they're still in the server
//    permission Bloo has the Fluxer permission the action needs
//    hierarchy  Bloo's highest role is above theirs
//    role       the role exists, isn't managed by an app, is below Bloo's
//               highest role, and (when given) carries no staff permission
//    channel    there's a channel to act in
//    approval   the server has a ban approval channel, and no ban for this
//               member is already waiting
//    budget     the server is under its per-minute limit for punishments,
//               so a flood of offences can't run away with the ladder
//
//  Test mode runs the same action checks without acting, so a test counter
//  says "would skip: Bloo's role is below theirs" before anyone relies on it.
// ============================================================

import db from '../../db.js';
import { Pipeline, stop } from './pipeline.js';
import { sourceById } from '../../config/punishSources.js';
import { inChannelList } from '../../utils/messageScope.js';
import {
  Permissions, getMemberRoleIds, fetchLiveRoles, buildPosMap, highestPosition, isAnyStaffPermission,
} from '../../config/guildPermissions.js';

const SNOWFLAKE = /^\d{15,22}$/;
export const BURST_MS = 5000;

// Punitive actions per server per minute. Raid Mode gets more room, since a
// raid is many accounts at once and that's what it's for.
export const BUDGET_PER_MIN = 30;
export const RAID_BUDGET_PER_MIN = 120;

// Prepared on first use: punishments.js imports this file before it
// creates its tables.
let stmts = null;
const sql = () => (stmts ??= {
  testGuild: db.prepare('SELECT 1 FROM punish_test_guilds WHERE guild_id = ?'),
  lastOffence: db.prepare('SELECT at FROM punish_offences WHERE guild_id = ? AND user_id = ? AND counter_id = ? AND test = ? AND removed_at IS NULL ORDER BY at DESC, id DESC LIMIT 1'),
});

const PERM_NAMES = new Map([
  [Permissions.MODERATE_MEMBERS, 'Timeout Members'],
  [Permissions.KICK_MEMBERS, 'Kick Members'],
  [Permissions.BAN_MEMBERS, 'Ban Members'],
  [Permissions.MANAGE_ROLES, 'Manage Roles'],
  [Permissions.MANAGE_MESSAGES, 'Manage Messages'],
]);

// ── Shared lookups, fetched once per step ──────────────────────
// state is shared by every action in one step, so a step with a timeout
// and a role asks Fluxer for the member and Bloo's roles once.
async function targetMember(ctx) {
  const s = ctx.state;
  if (!('member' in s)) s.member = s.memberGone ? null : await ctx.client.rest.get(`/guilds/${ctx.guildId}/members/${ctx.userId}`).catch(() => null);
  return s.member;
}
async function botMember(ctx) {
  const s = ctx.state;
  if (!('botMember' in s)) s.botMember = await ctx.client.rest.get(`/guilds/${ctx.guildId}/members/${ctx.client.user?.id}`).catch(() => null);
  return s.botMember;
}
async function roles(ctx) {
  ctx.state.roles ??= await fetchLiveRoles(ctx.client, ctx.guildId);
  return ctx.state.roles;
}
// Gateway roles carry a permissions object, REST roles a string.
const permOf = r => { try { return BigInt(r?.permissions?.toJSON?.() ?? r?.permissions ?? 0); } catch { return 0n; } };

async function botBits(ctx) {
  if (ctx.state.botBits != null) return ctx.state.botBits;
  const me = await botMember(ctx);
  if (!me) return (ctx.state.botBits = 0n);
  const byId = new Map((await roles(ctx)).map(r => [r.id, r]));
  let bits = permOf(byId.get(ctx.guildId));
  for (const id of getMemberRoleIds(me)) bits |= permOf(byId.get(id));
  if (bits & Permissions.ADMINISTRATOR) bits = Object.values(Permissions).reduce((a, b) => a | b, 0n);
  return (ctx.state.botBits = bits);
}
async function botTop(ctx) {
  const me = await botMember(ctx);
  return me ? highestPosition(getMemberRoleIds(me), buildPosMap(await roles(ctx))) : 0;
}

// ── Offence checks ─────────────────────────────────────────────
export const offenceChecks = new Pipeline('offence')
  .use('input', ctx => {
    if (!SNOWFLAKE.test(String(ctx.guildId)) || !SNOWFLAKE.test(String(ctx.userId))) return stop('no server or member to count against', { quiet: true });
    if (!ctx.counter && !sourceById(ctx.source)) return stop(`unknown source "${ctx.source}"`);
  })
  .use('server', async ctx => {
    const { isGuildBlocked } = await import('../guildBlacklist.js');
    if (isGuildBlocked(ctx.guildId)) return stop('this server is blocked from using Bloo', { quiet: true });
  })
  .use('self', ctx => {
    if (ctx.userId === ctx.client?.user?.id) return stop('that is Bloo itself', { quiet: true });
  })
  .use('bots', ctx => {
    if (!ctx.manual && (ctx.member?.user?.bot || ctx.member?.bot || ctx.isBot)) return stop('bots are only counted by a moderator', { quiet: true });
  })
  .use('staff', async ctx => {
    const { isStaff } = await import('../staffSystem.js');
    if (await isStaff(ctx.client, ctx.guildId, ctx.userId)) { ctx.staff = true; return stop('staff are never punished', { quiet: true }); }
  });

// ── Counter checks ─────────────────────────────────────────────
// `handled` is decided between `open` and `exempt`: past `open` a live
// escalating counter owns this offence, so the feature's own action stands
// down even if the member turns out to be exempt.
export const counterChecks = new Pipeline('counter')
  .use('enabled', ctx => {
    if (!ctx.c.enabled) return stop(`the ${ctx.c.name} counter is switched off`);
  })
  .use('open', async ctx => {
    const { RELEASED } = await import('../punishments.js');
    if (RELEASED) return;
    const { RELEASE_BUILD } = await import('../../config/features.js');
    if (RELEASE_BUILD) return stop('the punishment system is not released yet', { quiet: true });
    if (sql().testGuild.get(ctx.guildId)) return;
    const { isBotOwner } = await import('../staffSystem.js');
    if (ctx.c.created_by && isBotOwner(ctx.c.created_by)) return;
    return stop('the punishment system is not open in this server yet', { quiet: true });
  })
  .use('takeover', ctx => {
    if (!ctx.c.test_mode && ctx.c.source_mode !== 'quiet') ctx.takesOver = true;
  })
  .use('exempt', ctx => {
    // A thread counts as its parent channel.
    if (inChannelList(ctx.client, ctx.channelId, ctx.c.exempt_channels)) return stop('exempt channel', { quiet: true });
    const mine = [...getMemberRoleIds(ctx.member ?? {})].map(String);
    if (mine.some(r => ctx.c.exempt_roles.includes(r))) return stop('exempt role', { quiet: true });
  })
  .use('burst', ctx => {
    const last = sql().lastOffence.get(ctx.guildId, ctx.userId, ctx.c.id, ctx.c.test_mode ? 1 : 0);
    if (last && Math.floor(Date.now() / 1000) - last.at < BURST_MS / 1000) return stop('already counted in the last few seconds', { quiet: true });
  }, { when: ctx => !ctx.manual });

// ── Action checks ──────────────────────────────────────────────
// ctx.needs comes from the action's route (actions.js).
const budgets = new Map(); // guildId -> [timestamps ms]

export const actionChecks = new Pipeline('action')
  .use('member', async ctx => {
    if (!await targetMember(ctx)) return stop('they are no longer in the server');
  }, { when: ctx => ctx.needs.member })
  .use('permission', async ctx => {
    const need = ctx.needs.permission;
    if ((await botBits(ctx) & need) === 0n) return stop(`Bloo needs the ${PERM_NAMES.get(need) ?? 'right'} permission`);
  }, { when: ctx => ctx.needs.permission })
  .use('hierarchy', async ctx => {
    const target = await targetMember(ctx);
    if (!target) return; // the member check covers someone who left
    const pos = buildPosMap(await roles(ctx));
    if (await botTop(ctx) <= highestPosition(getMemberRoleIds(target), pos)) return stop("Bloo's highest role isn't above theirs");
  }, { when: ctx => ctx.needs.hierarchy })
  .use('role', async ctx => {
    const role = (await roles(ctx)).find(r => r.id === ctx.action.role_id);
    if (!role) return stop('that role no longer exists');
    if (role.managed) return stop('that role belongs to an app and can\'t be given or taken');
    if (await botTop(ctx) <= (role.position ?? 0)) return stop("that role is above Bloo's highest role");
    if (ctx.needs.role === 'give' && isAnyStaffPermission(permOf(role))) return stop('that role has staff permissions, so a punishment won\'t give it');
  }, { when: ctx => ctx.needs.role })
  .use('channel', ctx => {
    if (!ctx.channelId) return stop('there is no channel for it (the offence didn\'t happen in one)');
  }, { when: ctx => ctx.needs.channel })
  .use('approval', async ctx => {
    const { getBanConfig, listPendingApprovals } = await import('../banSystem.js');
    if (!getBanConfig(ctx.guildId)?.approval_channel) return stop('the server has no ban approval channel (`b!ban config channel`)');
    const waiting = listPendingApprovals(ctx.guildId).find(a => a.target_id === ctx.userId);
    if (waiting) return stop(`a ban for them is already waiting for approval (#${waiting.id})`);
  }, { when: ctx => ctx.needs.approval })
  .use('budget', ctx => {
    const cap = ctx.source === 'raidmode' ? RAID_BUDGET_PER_MIN : BUDGET_PER_MIN;
    const nowMs = Date.now();
    const recent = (budgets.get(ctx.guildId) ?? []).filter(t => nowMs - t < 60_000);
    budgets.set(ctx.guildId, recent);
    if (recent.length >= cap) return stop(`the server hit its limit of ${cap} punishments a minute, so this one was held back`);
    if (!ctx.dryRun) recent.push(nowMs);
    if (budgets.size > 5000) budgets.delete(budgets.keys().next().value);
  }, { when: ctx => ctx.needs.budget });

export function resetBudgets() { budgets.clear(); }
