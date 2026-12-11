// ============================================================
//  commands/moderation/punish.js
//  Requires Kick Members to look; Manage Server to change anything.
//
//  The punishment system (handlers/punishments.js): a server builds its
//  own counters, each with a ladder of steps, and points features at
//  them. Not released yet: works for bot owners and in test servers
//  (`b!punish testserver add`, bot owners only).
//
//    !punish                                  counters and what feeds them
//    !punish add|remove <counter>
//    !punish rename <counter> <new name>
//    !punish show <counter>                   settings, ladder and sources
//    !punish set <counter> on|off
//    !punish set <counter> fade window <time> | stepdown <time> | never
//    !punish set <counter> last repeat|stop
//    !punish set <counter> test on|off
//    !punish set <counter> log #channel|off
//    !punish set <counter> dm on|off
//    !punish set <counter> exempt role|channel @x… | exempt clear
//    !punish set <counter> raidbans approval|direct
//    !punish step <counter> <points> add <action>
//    !punish step <counter> <points> remove <n> | clear
//    !punish source <source> <counter> [weight] [escalate|quiet]
//      escalate: points count and the ladder runs (automatic features skip
//      their own action). quiet: points count, no step runs, the feature
//      keeps its own action. Manual commands (manual:warn, manual:mute,
//      manual:kick) only count once linked; the mod's action always happens.
//    !punish source <source> off [counter]
//    !punish sources                          every source and its counters
//    !punish import warnings [name]           turn the warning thresholds into a
//                                             counter fed by every warning
//    !punish testserver add|remove|list [server id]
//
//  Actions: dm <text> | warn [record] | timeout <time> | role @r [time] |
//  unrole @r | purge <minutes> | alert #channel [@role] | note | kick |
//  tempban <time> [hold <time>] | ban [delete] [hold <time>]
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { PUNISH_SOURCES, sourceById } from '../../config/punishSources.js';
import { isBotOwner, isRealOwner, getMemberPermissionBitsLive } from '../../handlers/staffSystem.js';
import {
  PunishError, RELEASED, punishmentsOpen, addTestGuild, removeTestGuild, listTestGuilds,
  listCounters, getCounter, listSteps, listSources, createCounter, renameCounter, deleteCounter,
  updateCounter, addStepAction, removeStepAction, removeStep, setSource, unsetSource,
  describeAction, formatDuration, parseDuration, ACTION_TYPES, importWarnThresholds,
  MAX_COUNTERS, MAX_STEPS, MAX_ACTIONS,
} from '../../handlers/punishments.js';

const ID = /^\d{15,22}$/;
const channelOf = a => a?.match(/^<#(\d{15,22})>$/)?.[1] ?? (ID.test(a ?? '') ? a : null);
const roleOf = a => a?.match(/^<@&(\d{15,22})>$/)?.[1] ?? (ID.test(a ?? '') ? a : null);
const onOff = a => (/^(on|yes|enable|true)$/i.test(a ?? '') ? true : /^(off|no|disable|false)$/i.test(a ?? '') ? false : null);
const TITLE = 'Punishments';

async function canChange(client, guildId, userId) {
  if (isBotOwner(userId) || await isRealOwner(guildId, userId)) return true;
  const bits = await getMemberPermissionBitsLive(client, guildId, userId).catch(() => 0n);
  return (bits & (Permissions.MANAGE_GUILD | Permissions.ADMINISTRATOR)) !== 0n;
}

// Turns `timeout 1h` style words into an action object for cleanAction.
export function parseAction(words) {
  const [type, ...rest] = words;
  const t = String(type ?? '').toLowerCase();
  const hold = () => { const i = rest.findIndex(w => w.toLowerCase() === 'hold'); return i >= 0 ? rest[i + 1] : undefined; };
  switch (t) {
    case 'dm': return { type: t, text: rest.join(' ') };
    case 'warn': return { type: t, thresholds: !/^(record|nothreshold|nothresholds)$/i.test(rest[0] ?? '') };
    case 'timeout': case 'mute': return { type: 'timeout', duration_s: rest[0] };
    case 'role': return { type: t, role_id: roleOf(rest[0]), duration_s: rest[1] };
    case 'unrole': return { type: t, role_id: roleOf(rest[0]) };
    case 'purge': return { type: t, minutes: rest[0] };
    case 'alert': return { type: t, channel_id: channelOf(rest[0]), role_id: rest[1] ? roleOf(rest[1]) : null };
    case 'note': case 'kick': return { type: t };
    case 'tempban': return { type: t, duration_s: rest[0], hold_s: hold() };
    case 'ban': return { type: t, delete_days: rest.some(w => w.toLowerCase() === 'delete') ? 1 : 0, hold_s: hold() };
    default: return { type: t };
  }
}

function fadeText(c) {
  if (c.fade === 'never') return 'points never fade (the log keeps 90 days)';
  if (c.fade === 'stepdown') return `one point off every ${formatDuration(c.stepdown_s)} without a new offence`;
  return `only offences in the last ${formatDuration(c.window_s)} count`;
}

function showCounter(c, guildId) {
  const steps = listSteps(c.id);
  const sources = listSources(guildId).filter(s => s.counter_id === c.id);
  const lines = [
    `**Status:** ${c.enabled ? 'On' : 'Off'}${c.test_mode ? ', **test mode** (records offences and says what would happen, punishes nobody)' : ''}`,
    `**Fading:** ${fadeText(c)}`,
    `**After the last step:** ${c.after_last === 'repeat' ? 'repeat it on every new offence' : 'nothing more'}`,
    `**Log:** ${c.log_channel_id ? `<#${c.log_channel_id}>` : 'off'} · **DM progress:** ${c.dm_progress ? 'on' : 'off'}`,
  ];
  if (c.exempt_roles.length || c.exempt_channels.length) {
    lines.push(`**Exempt:** ${[...c.exempt_roles.map(r => `<@&${r}>`), ...c.exempt_channels.map(x => `<#${x}>`)].join(', ')}`);
  }
  lines.push(`**Fed by:** ${sources.length ? sources.map(s => `${sourceById(s.source)?.label ?? s.source}${s.weight > 1 ? ` (×${s.weight})` : ''}${s.mode === 'quiet' ? ' (quiet)' : ''}`).join(', ') : 'nothing yet, only b!strike'}`);
  if (sources.some(s => s.source === 'raidmode')) lines.push(`**Raid Mode bans:** ${c.raid_skip_approval ? 'happen straight away' : 'go through ban approval'}`);
  lines.push('', `**Ladder** (${steps.length} of ${MAX_STEPS} steps)`);
  if (!steps.length) lines.push('No steps yet.');
  for (const s of steps) {
    lines.push(`**${s.points} point${s.points === 1 ? '' : 's'}**`);
    s.actions.forEach((a, i) => lines.push(`${i + 1}. ${describeAction(a)}`));
  }
  let text = lines.join('\n');
  if (text.length > 4000) text = `${text.slice(0, 3990)}\n…`;
  return text;
}

export default {
  name: 'punish',
  aliases: ['punishments', 'counter', 'counters'],
  description: 'Design your own punishments. Make counters, give each a ladder of steps (DM, warn, timeout, role, purge, kick, tempban, ban and more), and choose which features add points to them.',
  example: '{prefix}punish add spam\n{prefix}punish step spam 3 add timeout 10m\n{prefix}punish step spam 5 add ban\n{prefix}punish source automod:spam spam\n{prefix}punish show spam',
  usage: '{prefix}punish\n{prefix}punish add|remove <counter>\n{prefix}punish rename <counter> <new>\n{prefix}punish show <counter>\n{prefix}punish set <counter> on|off | fade window|stepdown <time> | fade never | last repeat|stop | test on|off | log #channel|off | dm on|off | exempt role|channel @x… | exempt clear | raidbans approval|direct\n{prefix}punish step <counter> <points> add <action> | remove <n> | clear\n{prefix}punish source <source> <counter> [weight] [escalate|quiet] | source <source> off [counter]\n{prefix}punish sources\n{prefix}punish import warnings [name]',
  category: 'moderation',
  requiredPermission: Permissions.KICK_MEMBERS,
  hidden: !RELEASED,
  cooldown: 2,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    if (!guildId) return;
    const p = prefix ?? process.env.PREFIX ?? 'b!';
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const userId = message.author.id;
    const sub = (args[0] ?? '').toLowerCase();

    // Test servers, bot owners only. Works anywhere so it can open a server.
    if (sub === 'testserver' || sub === 'testservers') {
      if (!isBotOwner(userId)) return reply(Embed.warning('Only Bloo\'s owners can choose test servers.', TITLE));
      const op = (args[1] ?? 'list').toLowerCase();
      const target = ID.test(args[2] ?? '') ? args[2] : guildId;
      if (op === 'add') return reply(Embed.success(addTestGuild(target, userId) ? `\`${target}\` can now use the punishment system.` : `\`${target}\` was already a test server.`, TITLE));
      if (op === 'remove') return reply(Embed.success(removeTestGuild(target) ? `\`${target}\` is no longer a test server. Its counters stay but can't be changed until release.` : `\`${target}\` wasn't a test server.`, TITLE));
      const rows = listTestGuilds();
      return reply(Embed.info(rows.length ? rows.map(r => `\`${r.guild_id}\` added <t:${r.added_at}:R>`).join('\n') : 'No test servers yet.', 'Punishment test servers'));
    }

    if (!await punishmentsOpen(guildId, userId)) {
      return reply(Embed.info('The punishment system is still being tested and isn\'t open to every server yet.', TITLE));
    }

    if (!sub || sub === 'list') {
      const counters = listCounters(guildId);
      const sources = listSources(guildId);
      if (!counters.length) {
        return reply(Embed.info(`No counters yet. Make one with \`${p}punish add <name>\`, give it steps with \`${p}punish step\`, then point features at it with \`${p}punish source\`.\n\nUntil a feature is pointed at a counter it keeps its own action, so nothing changes until you set one up.`, TITLE));
      }
      const lines = counters.map(c => {
        const n = listSteps(c.id).length;
        const fed = sources.filter(s => s.counter_id === c.id).map(s => sourceById(s.source)?.label ?? s.source);
        return `**${c.name}**${c.enabled ? '' : ' (off)'}${c.test_mode ? ' 🧪 test mode' : ''}: ${n} step${n === 1 ? '' : 's'}, fed by ${fed.length ? fed.join(', ') : 'b!strike only'}`;
      });
      lines.push('', `-# ${counters.length} of ${MAX_COUNTERS} counters. \`${p}punish show <counter>\` for the ladder.`);
      return reply(Embed.info(lines.join('\n'), TITLE));
    }

    if (sub === 'sources') {
      const linked = listSources(guildId);
      const lines = PUNISH_SOURCES.map(s => {
        const to = linked.filter(l => l.source === s.id).map(l => `${l.name}${l.weight > 1 ? ` ×${l.weight}` : ''}${l.mode === 'quiet' ? ' (quiet)' : ''}`);
        return `\`${s.id}\` ${s.label}: ${!s.wired ? '*coming later*' : to.length ? `→ ${to.join(', ')}` : s.manual ? 'not counted' : 'its own action'}`;
      });
      return reply(Embed.info(`${lines.join('\n')}\n\n-# \`${p}punish source <source> <counter> [weight] [quiet]\` points one at a counter. Quiet counts without running the ladder.`, 'Punishment sources'));
    }

    if (sub === 'show' || sub === 'view') {
      const c = getCounter(guildId, args[1]);
      if (!c) return reply(Embed.warning(`There's no counter called "${args[1] ?? ''}". \`${p}punish\` lists them.`, TITLE));
      return reply(Embed.info(showCounter(c, guildId), `Counter: ${c.name}`));
    }

    // Everything below changes settings.
    if (!await canChange(client, guildId, userId)) {
      return reply(Embed.warning('Changing punishments needs Manage Server. Moderators can look and use `b!strike`.', TITLE));
    }

    try {
      if (sub === 'import') {
        if ((args[1] ?? '').toLowerCase() !== 'warnings') {
          return reply(Embed.warning(`Use \`${p}punish import warnings [name]\`. It turns your warning thresholds into a counter that every warning feeds.`, TITLE));
        }
        const r = await importWarnThresholds(guildId, userId, args[2] ?? 'warnings');
        return reply(Embed.success([
          `Made **${r.counter.name}** from your ${r.steps} warning threshold${r.steps === 1 ? '' : 's'}. Every warning now adds a point, wherever it comes from, and this counter replaces the thresholds.`,
          r.fade === 'window' ? `Points fade like your warnings did: ${formatDuration(r.counter.window_s)}.` : 'Your warnings don\'t decay, so points stay for 90 days (the longest a record is kept).',
          `${r.backfilled} active warning${r.backfilled === 1 ? ' was' : 's were'} copied in, so members keep their count.`,
          '',
          'Bans and tempbans from it now go through ban approval.',
          `Your thresholds are still saved. They apply again if you switch the counter off (\`${p}punish set ${r.counter.name} off\`) or unlink it (\`${p}punish source warnings off\`).`,
        ].join('\n'), TITLE));
      }
      if (sub === 'add' || sub === 'create' || sub === 'new') {
        const c = createCounter(guildId, args[1], userId);
        return reply(Embed.success(`Made **${c.name}**. Only offences in the last 7 days count, which \`${p}punish set ${c.name} fade\` changes.\nNext: \`${p}punish step ${c.name} 3 add timeout 10m\``, TITLE));
      }
      if (sub === 'remove' || sub === 'delete') {
        const c = deleteCounter(guildId, args[1]);
        return reply(Embed.success(`Removed **${c.name}**, its ladder and its sources. Features that fed only this counter are back to their own actions. Its offences stay in members' records until they age out.`, TITLE));
      }
      if (sub === 'rename') {
        const c = renameCounter(guildId, args[1], args[2]);
        return reply(Embed.success(`Renamed to **${c.name}**.`, TITLE));
      }

      if (sub === 'set') {
        const name = args[1];
        const what = (args[2] ?? '').toLowerCase();
        const v = args[3];
        const done = c => reply(Embed.success(showCounter(c, guildId), `Counter: ${c.name}`));
        if (onOff(what) != null) return done(updateCounter(guildId, name, { enabled: onOff(what) }));
        if (what === 'fade') {
          const mode = (v ?? '').toLowerCase();
          if (mode === 'never') return done(updateCounter(guildId, name, { fade: 'never' }));
          if (mode === 'window') return done(updateCounter(guildId, name, { fade: 'window', window_s: args[4] ?? 604800 }));
          if (mode === 'stepdown') return done(updateCounter(guildId, name, { fade: 'stepdown', stepdown_s: args[4] ?? 86400 }));
          if (parseDuration(mode) != null) return done(updateCounter(guildId, name, { fade: 'window', window_s: mode }));
          return reply(Embed.warning(`Use \`${p}punish set ${name} fade window 7d\`, \`fade stepdown 1d\` or \`fade never\`.`, TITLE));
        }
        if (what === 'raidbans' || what === 'raidban') {
          const m = (v ?? '').toLowerCase();
          if (m !== 'direct' && m !== 'approval') return reply(Embed.warning(`Use \`${p}punish set ${name} raidbans approval\` or \`raidbans direct\`. Direct lets ban steps reached from Raid Mode ban straight away.`, TITLE));
          return done(updateCounter(guildId, name, { raid_skip_approval: m === 'direct' }));
        }
        if (what === 'last') return done(updateCounter(guildId, name, { after_last: (v ?? '').toLowerCase() }));
        if (what === 'test') {
          if (onOff(v) == null) return reply(Embed.warning(`Use \`${p}punish set ${name} test on|off\`.`, TITLE));
          return done(updateCounter(guildId, name, { test_mode: onOff(v) }));
        }
        if (what === 'dm') {
          if (onOff(v) == null) return reply(Embed.warning(`Use \`${p}punish set ${name} dm on|off\`.`, TITLE));
          return done(updateCounter(guildId, name, { dm_progress: onOff(v) }));
        }
        if (what === 'log') {
          if (onOff(v) === false) return done(updateCounter(guildId, name, { log_channel_id: null }));
          const ch = v?.toLowerCase() === 'here' ? message.channelId : channelOf(v);
          if (!ch) return reply(Embed.warning(`Use \`${p}punish set ${name} log #channel\`, \`log here\` or \`log off\`.`, TITLE));
          return done(updateCounter(guildId, name, { log_channel_id: ch }));
        }
        if (what === 'exempt') {
          const kind = (v ?? '').toLowerCase();
          if (kind === 'clear') return done(updateCounter(guildId, name, { exempt_roles: [], exempt_channels: [] }));
          const list = args.slice(4);
          if (kind === 'role' || kind === 'roles') {
            const ids = list.map(roleOf);
            if (!ids.length || ids.includes(null)) return reply(Embed.warning('Mention the roles to exempt.', TITLE));
            return done(updateCounter(guildId, name, { exempt_roles: ids }));
          }
          if (kind === 'channel' || kind === 'channels') {
            const ids = list.map(channelOf);
            if (!ids.length || ids.includes(null)) return reply(Embed.warning('Mention the channels to exempt.', TITLE));
            return done(updateCounter(guildId, name, { exempt_channels: ids }));
          }
          return reply(Embed.warning(`Use \`${p}punish set ${name} exempt role @role…\`, \`exempt channel #channel…\` or \`exempt clear\`. The list you give replaces the old one.`, TITLE));
        }
        return reply(Embed.warning(`Settings: on, off, fade, last, test, log, dm, exempt, raidbans. \`${p}help punish\` shows them all.`, TITLE));
      }

      if (sub === 'step' || sub === 'steps') {
        const [, name, points, op] = args;
        const o = (op ?? '').toLowerCase();
        if (o === 'add') {
          const action = parseAction(args.slice(4));
          if (!action.type) return reply(Embed.warning(`Which action? ${ACTION_TYPES.join(', ')}.`, TITLE));
          const step = await addStepAction(guildId, name, points, action);
          return reply(Embed.success(`**${getCounter(guildId, name).name}** at ${step.points}:\n${step.actions.map((a, i) => `${i + 1}. ${describeAction(a)}`).join('\n')}\n\n-# Up to ${MAX_ACTIONS} actions a step.`, TITLE));
        }
        if (o === 'remove') {
          const left = removeStepAction(guildId, name, points, args[4]);
          return reply(Embed.success(left ? `Removed. That step now has ${left.actions.length} action${left.actions.length === 1 ? '' : 's'}.` : 'Removed, and the step with it since it had nothing left.', TITLE));
        }
        if (o === 'clear') {
          return reply(removeStep(guildId, name, points) ? Embed.success(`Removed the step at ${points}.`, TITLE) : Embed.warning(`There's no step at ${points}.`, TITLE));
        }
        return reply(Embed.warning(`Use \`${p}punish step <counter> <points> add <action>\`, \`remove <n>\` or \`clear\`.\nActions: dm <text>, warn [record], timeout <time>, role @role [time], unrole @role, purge <minutes>, alert #channel [@role], note, kick, tempban <time> [hold <time>], ban [delete] [hold <time>].`, TITLE));
      }

      if (sub === 'source') {
        const src = args[1];
        const second = args[2];
        if (onOff(second) === false) {
          const n = unsetSource(guildId, src, args[3] ?? null);
          return reply(Embed.success(n ? `${sourceById(src).label} no longer feeds ${args[3] ? `**${args[3]}**` : 'any counter'}.${args[3] ? '' : ' It uses its own action again.'}` : 'That source wasn\'t feeding it.', TITLE));
        }
        const opts = args.slice(3).map(x => x.toLowerCase());
        const weight = opts.find(x => /^\d+$/.test(x)) ?? 1;
        const mode = opts.find(x => x === 'quiet' || x === 'escalate') ?? 'escalate';
        const r = setSource(guildId, src, second, weight, mode);
        const effect = r.mode === 'quiet'
          ? 'It only counts: no step runs from it'
          : r.source.manual ? 'The moderator\'s action still happens, and the ladder runs on top'
            : `Its own action is skipped while a live counter takes it${r.counter.test_mode ? ' (this counter is in test mode, so the old action still runs for now)' : ''}`;
        return reply(Embed.success(`${r.source.label} now adds **${r.weight}** point${r.weight === 1 ? '' : 's'} to **${r.counter.name}**. ${effect}.`, TITLE));
      }
    } catch (e) {
      if (e instanceof PunishError) return reply(Embed.warning(e.message, TITLE));
      throw e;
    }

    return reply(Embed.warning(`Unknown option. \`${p}help punish\` lists them.`, TITLE));
  },
};
