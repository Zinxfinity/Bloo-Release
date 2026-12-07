// ============================================================
//  commands/moderation/safeword.js
//  Requires Kick Members to look, end or test; Manage Server to change
//  settings.
//
//  Safeword (suggested by ohsnapseabass#6969): a phrase members say when
//  something is wrong and no moderator is around. Bloo then slows the
//  channel, locks channels, turns Raid Mode on and alerts staff, for a set
//  time. Same data as the dashboard's Safeword page (handlers/safeWord.js).
//
//    !safeword                         settings and whether one is running
//    !safeword on|off
//    !safeword phrase add|remove <phrase>    (the command message is deleted)
//    !safeword who everyone | who roles @Role…
//    !safeword bypass add|remove @user|@role…  | bypass list
//    !safeword duration <time>          1m to 24h
//    !safeword slowmode on|off|<time>
//    !safeword lock off | here | #channel…
//    !safeword raidmode on|off
//    !safeword ping @role|off
//    !safeword alert #channel|here
//    !safeword delete on|off           delete the message that used it
//    !safeword limit user|channel <n>  per 24 hours, 0 = no limit
//    !safeword overuse off | warn <after> | timeout <after> <time>
//    !safeword uses                    the last 15 uses
//    !safeword test                    run it now, as a test
//    !safeword end                     undo everything now
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { isChannelInGuild } from '../../utils/channelGuard.js';
import { isBotOwner, isRealOwner, getMemberPermissionBitsLive } from '../../handlers/staffSystem.js';
import {
  SafewordError, getSafewordConfig, setSafewordConfig, describeActions, getActiveSafeword,
  recentSafewordUses, triggerSafeword, endSafeword, formatDuration, normalizePhrase,
  MAX_PHRASES, USER_DAILY_MAX, CHANNEL_DAILY_MAX, OVER_AFTER_MAX,
} from '../../handlers/safeWord.js';

const ID = /^\d{15,22}$/;
const channelOf = a => a?.match(/^<#(\d{15,22})>$/)?.[1] ?? (ID.test(a ?? '') ? a : null);
const roleOf = a => a?.match(/^<@&(\d{15,22})>$/)?.[1] ?? null;
const userOf = a => a?.match(/^<@!?(\d{15,22})>$/)?.[1] ?? null;
const onOff = a => (/^(on|yes|enable|true)$/i.test(a ?? '') ? 1 : /^(off|no|disable|false)$/i.test(a ?? '') ? 0 : null);

async function canChange(client, guildId, userId) {
  if (isBotOwner(userId) || await isRealOwner(guildId, userId)) return true;
  const bits = await getMemberPermissionBitsLive(client, guildId, userId).catch(() => 0n);
  return (bits & (Permissions.MANAGE_GUILD | Permissions.ADMINISTRATOR)) !== 0n;
}

function overview(cfg, active, p) {
  const actions = describeActions(cfg);
  const lines = [
    `**Status:** ${cfg.enabled ? 'On' : 'Off'}${cfg.phrases.length ? `, ${cfg.phrases.length} phrase${cfg.phrases.length === 1 ? '' : 's'} (\`${p}safeword phrase list\`)` : ', no phrases yet'}`,
    `**Who can use it:** ${cfg.trigger_mode === 'roles' ? (cfg.trigger_roles.length ? cfg.trigger_roles.map(r => `<@&${r}>`).join(', ') : 'nobody yet, add roles') : 'everyone'}`,
    `**Bypass:** ${[...cfg.bypass_users.map(u => `<@${u}>`), ...cfg.bypass_roles.map(r => `<@&${r}>`)].join(', ') || 'staff only'}`,
    `**What it does, for ${formatDuration(cfg.duration_s)}:**\n${actions.length ? actions.map(a => `- ${a}`).join('\n') : '- Nothing yet besides the alert'}`,
    `**Alert:** ${cfg.alert_channel_id ? `<#${cfg.alert_channel_id}>` : 'the channel it\'s used in'}${cfg.delete_trigger ? ', and the message that used it is deleted' : ''}`,
    `**Limits (24 hours):** ${cfg.user_daily || 'no limit'} per member, ${cfg.channel_daily || 'no limit'} per channel`,
    `**Overuse:** ${cfg.over_action === 'none' ? 'nothing beyond a DM' : cfg.over_action === 'warn' ? `a warning every ${cfg.over_after} attempt${cfg.over_after === 1 ? '' : 's'} past the limit` : `a ${formatDuration(cfg.over_timeout_s)} timeout every ${cfg.over_after} attempt${cfg.over_after === 1 ? '' : 's'} past the limit`}`,
  ];
  if (active) lines.push(`\n🚨 **Running now**, started by <@${active.user_id}>, ends <t:${active.ends_at}:R>. \`${p}safeword end\` undoes it.`);
  return lines.join('\n');
}

export default {
  name: 'safeword',
  aliases: ['sw'],
  description: 'A phrase members can say when something is wrong and no moderator is around. Bloo slows the channel, locks channels, turns Raid Mode on and alerts staff for a set time.',
  example: '{prefix}safeword phrase add red alert\n{prefix}safeword lock here\n{prefix}safeword ping @Moderators\n{prefix}safeword limit user 2\n{prefix}safeword overuse timeout 3 1h\n{prefix}safeword on',
  usage: '{prefix}safeword [on|off]\n{prefix}safeword phrase add|remove|list [phrase]\n{prefix}safeword who everyone | who roles @Role…\n{prefix}safeword bypass add|remove|list [@user|@role…]\n{prefix}safeword duration <1m-24h>\n{prefix}safeword slowmode on|off|<time>\n{prefix}safeword lock off|here|#channel…\n{prefix}safeword raidmode on|off\n{prefix}safeword ping @role|off\n{prefix}safeword alert #channel|here\n{prefix}safeword delete on|off\n{prefix}safeword limit user|channel <n>\n{prefix}safeword overuse off | warn <after> | timeout <after> <time>\n{prefix}safeword uses | test | end',
  category: 'moderation',
  requiredPermission: Permissions.KICK_MEMBERS,

  cooldown: 3,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    if (!guildId) return;
    const p = prefix ?? process.env.PREFIX ?? 'b!';
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const sub = (args[0] ?? '').toLowerCase();
    const title = 'Safeword';

    if (!sub || sub === 'status' || sub === 'config' || sub === 'settings') {
      return reply(Embed.info(overview(getSafewordConfig(guildId), getActiveSafeword(guildId), p), title));
    }

    if (sub === 'end' || sub === 'stop') {
      const r = await endSafeword(client, guildId, message.author.id);
      return reply(r ? Embed.success(r.problems.length ? `Ended, but Bloo couldn't undo ${r.problems.join(', ')}. Please check by hand.` : 'Ended. Everything it changed is back as it was.', title)
        : Embed.info('No safeword is running.', title));
    }

    if (sub === 'uses' || sub === 'history') {
      const rows = recentSafewordUses(guildId, 15);
      if (!rows.length) return reply(Embed.info('Nobody has used the safeword in the last 30 days.', title));
      const why = { user_limit: 'refused, member limit', channel_limit: 'refused, channel limit' };
      return reply(Embed.info(rows.map(r => `<t:${r.at}:R> <@${r.user_id}> in <#${r.channel_id}>${r.refused ? ` (${why[r.refused] ?? 'refused'})` : ''}`).join('\n'), 'Safeword uses'));
    }

    if (sub === 'test') {
      const cfg = getSafewordConfig(guildId);
      if (!describeActions(cfg).length && !cfg.alert_channel_id) {
        return reply(Embed.warning(`Nothing is set up to happen yet. Try \`${p}safeword slowmode on\` or \`${p}safeword lock here\` first.`, title));
      }
      const r = await triggerSafeword(client, guildId, message.channelId, message.author.id, cfg, { test: true });
      return reply(Embed.success(`${r.extended ? 'A safeword was already running, so it was extended' : 'Test started'}. It ends <t:${r.endsAt}:R>, or now with \`${p}safeword end\`.`, title));
    }

    // Everything below changes settings.
    if (!await canChange(client, guildId, message.author.id)) {
      return reply(Embed.warning('Changing the safeword needs Manage Server. Moderators can look, test it and end it.', title));
    }

    const save = async (patch, done) => {
      try {
        const cfg = setSafewordConfig(guildId, patch);
        const notes = cfg.notes?.length ? `\n-# ${cfg.notes.join(' ')}` : '';
        return reply(Embed.success(`${typeof done === 'function' ? done(cfg) : done}${notes}`, title));
      } catch (e) {
        if (e instanceof SafewordError) return reply(Embed.warning(e.message, title));
        throw e;
      }
    };
    const a1 = args[1]?.toLowerCase();

    if (sub === 'on' || sub === 'off') {
      return save({ enabled: sub === 'on' }, sub === 'on'
        ? 'The safeword is **on**. Say one of the phrases as a whole message to use it.'
        : 'The safeword is **off**. Your settings are kept.');
    }

    if (sub === 'phrase' || sub === 'phrases') {
      const cfg = getSafewordConfig(guildId);
      if (!a1 || a1 === 'list') {
        return reply(Embed.info(cfg.phrases.length ? cfg.phrases.map(x => `- ${x}`).join('\n') + `\n\n-# ${cfg.phrases.length} of ${MAX_PHRASES}. A phrase only works as a whole message.` : `No phrases yet. \`${p}safeword phrase add <phrase>\``, 'Safeword phrases'));
      }
      const text = normalizePhrase(args.slice(2).join(' '));
      if (!text) return reply(Embed.warning(`Usage: \`${p}safeword phrase ${a1} <phrase>\``, title));
      // So the new phrase doesn't sit in the channel for everyone to read.
      message.delete?.().catch?.(() => {});
      if (a1 === 'add') return save({ phrases: [...cfg.phrases, text] }, `Phrase added. Your message was deleted so it doesn't stay in the channel.`);
      if (a1 === 'remove' || a1 === 'delete') {
        if (!cfg.phrases.includes(text)) return reply(Embed.warning('That isn\'t one of the phrases.', title));
        return save({ phrases: cfg.phrases.filter(x => x !== text) }, 'Phrase removed.');
      }
      return reply(Embed.warning(`Usage: \`${p}safeword phrase add|remove|list [phrase]\``, title));
    }

    if (sub === 'who') {
      if (a1 === 'everyone') return save({ trigger_mode: 'everyone' }, 'Everyone can use the safeword (within the limits).');
      if (a1 === 'roles' || a1 === 'role') {
        const roles = args.slice(2).map(roleOf).filter(Boolean);
        if (!roles.length) return reply(Embed.warning(`Mention the roles: \`${p}safeword who roles @Members @Regulars\``, title));
        return save({ trigger_mode: 'roles', trigger_roles: roles }, `Only ${roles.map(r => `<@&${r}>`).join(', ')} can use the safeword now, plus anyone on the bypass list and staff.`);
      }
      return reply(Embed.warning(`Usage: \`${p}safeword who everyone\` or \`${p}safeword who roles @Role…\``, title));
    }

    if (sub === 'bypass') {
      const cfg = getSafewordConfig(guildId);
      if (!a1 || a1 === 'list') {
        const all = [...cfg.bypass_users.map(u => `<@${u}>`), ...cfg.bypass_roles.map(r => `<@&${r}>`)];
        return reply(Embed.info(`${all.length ? all.join(', ') : 'Nobody yet.'}\n\n-# These can always use the safeword and skip its limits. Staff do too.`, 'Safeword bypass'));
      }
      if (a1 !== 'add' && a1 !== 'remove') return reply(Embed.warning(`Usage: \`${p}safeword bypass add|remove @user|@role…\``, title));
      const users = args.slice(2).map(userOf).filter(Boolean);
      const roles = args.slice(2).map(roleOf).filter(Boolean);
      if (!users.length && !roles.length) return reply(Embed.warning('Mention the members or roles.', title));
      const merge = (list, add) => (a1 === 'add' ? [...new Set([...list, ...add])] : list.filter(x => !add.includes(x)));
      return save({ bypass_users: merge(cfg.bypass_users, users), bypass_roles: merge(cfg.bypass_roles, roles) },
        `${a1 === 'add' ? 'Added to' : 'Removed from'} the bypass list: ${[...users.map(u => `<@${u}>`), ...roles.map(r => `<@&${r}>`)].join(', ')}.`);
    }

    if (sub === 'duration' || sub === 'time') {
      if (!args[1]) return reply(Embed.warning(`Usage: \`${p}safeword duration 10m\` (1m to 24h)`, title));
      return save({ duration_s: args.slice(1).join('') }, c => `Everything the safeword does now lasts **${formatDuration(c.duration_s)}**.`);
    }

    if (sub === 'slowmode') {
      const flag = onOff(a1);
      if (flag === 0) return save({ act_slowmode: 0 }, 'The safeword no longer sets slowmode.');
      if (flag === 1) return save({ act_slowmode: 1 }, c => `The safeword sets a **${formatDuration(c.slowmode_s)}** slowmode in the channel it's used in.`);
      if (!args[1]) return reply(Embed.warning(`Usage: \`${p}safeword slowmode on|off|<time>\`, like \`${p}safeword slowmode 30s\``, title));
      return save({ act_slowmode: 1, slowmode_s: args.slice(1).join('') }, c => `The safeword sets a **${formatDuration(c.slowmode_s)}** slowmode in the channel it's used in.`);
    }

    if (sub === 'lock') {
      if (onOff(a1) === 0) return save({ act_lock: 0 }, 'The safeword no longer locks channels.');
      if (a1 === 'here' || onOff(a1) === 1) return save({ act_lock: 1, lock_channels: [] }, 'The safeword locks the channel it\'s used in.');
      const ids = args.slice(1).map(channelOf).filter(Boolean);
      if (!ids.length) return reply(Embed.warning(`Usage: \`${p}safeword lock off\`, \`${p}safeword lock here\` or \`${p}safeword lock #general #media\``, title));
      for (const id of ids) {
        if (!await isChannelInGuild(client, guildId, id)) return reply(Embed.warning(`<#${id}> isn't in this server.`, title));
      }
      return save({ act_lock: 1, lock_channels: ids }, `The safeword locks ${ids.map(id => `<#${id}>`).join(', ')}.`);
    }

    if (sub === 'raidmode' || sub === 'raid') {
      const flag = onOff(a1);
      if (flag === null) return reply(Embed.warning(`Usage: \`${p}safeword raidmode on|off\``, title));
      return save({ act_raidmode: flag }, flag
        ? `The safeword turns Raid Mode on, which removes new accounts as they join (\`${p}antiraid raid\` sets the age and action). It's turned off again afterwards unless it was already on.`
        : 'The safeword no longer turns Raid Mode on.');
    }

    if (sub === 'ping') {
      if (onOff(a1) === 0) return save({ act_ping: 0 }, 'The alert no longer pings a role.');
      const role = roleOf(args[1]);
      if (!role) return reply(Embed.warning(`Usage: \`${p}safeword ping @Moderators\` or \`${p}safeword ping off\``, title));
      return save({ act_ping: 1, ping_role_id: role }, `The alert pings <@&${role}>.`);
    }

    if (sub === 'alert') {
      if (a1 === 'here' || onOff(a1) === 0) return save({ alert_channel_id: null }, 'The alert is posted in the channel the safeword is used in.');
      const id = channelOf(args[1]);
      if (!id || !await isChannelInGuild(client, guildId, id)) return reply(Embed.warning(`Usage: \`${p}safeword alert #mod-alerts\` or \`${p}safeword alert here\``, title));
      return save({ alert_channel_id: id }, `The alert is posted in <#${id}>.`);
    }

    if (sub === 'delete') {
      const flag = onOff(a1);
      if (flag === null) return reply(Embed.warning(`Usage: \`${p}safeword delete on|off\``, title));
      return save({ delete_trigger: flag }, flag ? 'The message that uses the safeword is deleted straight away, so fewer people see the phrase.' : 'The message that uses the safeword stays.');
    }

    if (sub === 'limit') {
      const n = Number(args[2]);
      if (a1 === 'user' || a1 === 'member') {
        if (!Number.isInteger(n)) return reply(Embed.warning(`Usage: \`${p}safeword limit user <0-${USER_DAILY_MAX}>\` (0 = no limit)`, title));
        return save({ user_daily: n }, n ? `Each member can use it **${n}** time${n === 1 ? '' : 's'} in 24 hours.` : 'Members have no limit now.');
      }
      if (a1 === 'channel') {
        if (!Number.isInteger(n)) return reply(Embed.warning(`Usage: \`${p}safeword limit channel <0-${CHANNEL_DAILY_MAX}>\` (0 = no limit)`, title));
        return save({ channel_daily: n }, n ? `It can be used **${n}** time${n === 1 ? '' : 's'} per channel in 24 hours.` : 'Channels have no limit now.');
      }
      return reply(Embed.warning(`Usage: \`${p}safeword limit user|channel <n>\``, title));
    }

    if (sub === 'overuse') {
      if (onOff(a1) === 0 || a1 === 'none') return save({ over_action: 'none' }, 'Going past the limit only gets a DM now.');
      const after = Number(args[2]);
      if ((a1 === 'warn' || a1 === 'timeout') && !Number.isInteger(after)) {
        return reply(Embed.warning(`Usage: \`${p}safeword overuse warn <1-${OVER_AFTER_MAX}>\` or \`${p}safeword overuse timeout <1-${OVER_AFTER_MAX}> <time>\``, title));
      }
      if (a1 === 'warn') {
        return save({ over_action: 'warn', over_after: after }, `Every ${after} attempt${after === 1 ? '' : 's'} past the limit gets a warning, which counts toward your warn thresholds.`);
      }
      if (a1 === 'timeout') {
        const patch = { over_action: 'timeout', over_after: after };
        if (args[3]) patch.over_timeout_s = args.slice(3).join('');
        return save(patch, c => `Every ${after} attempt${after === 1 ? '' : 's'} past the limit gets a **${formatDuration(c.over_timeout_s)}** timeout.`);
      }
      return reply(Embed.warning(`Usage: \`${p}safeword overuse off | warn <after> | timeout <after> <time>\``, title));
    }

    return reply(Embed.info(`Unknown option. \`${p}help safeword\` lists them all.`, title));
  },
};
