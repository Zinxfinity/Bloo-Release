// ============================================================
//  commands/moderation/strike.js
//  Requires Kick Members.
//
//  Adds points to a member on one of the server's punishment counters
//  (handlers/punishments.js), and runs whatever step that reaches. Part
//  of the punishment system, which isn't released yet: works for bot
//  owners and in test servers.
//
//    !strike @user <counter> [points] [reason]
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions, canActOnLive } from '../../config/guildPermissions.js';
import { isBotOwner, isRealOwner } from '../../handlers/staffSystem.js';
import { RELEASED, MAX_POINTS, punishmentsOpen, getCounter, reportOffence } from '../../handlers/punishments.js';

const TITLE = 'Strike';
const userOf = a => a?.match(/^<@!?(\d{15,22})>$/)?.[1] ?? (/^\d{15,22}$/.test(a ?? '') ? a : null);

export default {
  name: 'strike',
  description: 'Add points to a member on one of your punishment counters. Whatever step that reaches runs, same as an automatic offence.',
  example: '{prefix}strike @Sam spam\n{prefix}strike @Sam language 2 Slurs in #general',
  usage: '{prefix}strike <@user|id> <counter> [points] [reason]',
  category: 'moderation',
  requiredPermission: Permissions.KICK_MEMBERS,
  hidden: !RELEASED,
  cooldown: 3,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    if (!guildId) return;
    const p = prefix ?? process.env.PREFIX ?? 'b!';
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const executorId = message.author.id;

    if (!await punishmentsOpen(guildId, executorId)) {
      return reply(Embed.info('The punishment system is still being tested and isn\'t open to every server yet.', TITLE));
    }

    const targetId = userOf(args[0]);
    if (!targetId || !args[1]) return reply(Embed.warning(`Use \`${p}strike @user <counter> [points] [reason]\`. \`${p}punish\` lists your counters.`, TITLE));
    if (targetId === executorId) return reply(Embed.warning('You can\'t strike yourself.', TITLE));

    const counter = getCounter(guildId, args[1]);
    if (!counter) return reply(Embed.warning(`There's no counter called "${args[1]}". \`${p}punish\` lists them.`, TITLE));
    if (!counter.enabled) return reply(Embed.warning(`**${counter.name}** is off. \`${p}punish set ${counter.name} on\` turns it on.`, TITLE));

    let points = 1, rest = args.slice(2);
    if (/^\d+$/.test(rest[0] ?? '')) {
      points = Number(rest[0]);
      rest = rest.slice(1);
      if (points < 1 || points > MAX_POINTS) return reply(Embed.warning(`Points are 1 to ${MAX_POINTS}.`, TITLE));
    }
    const reason = rest.join(' ').slice(0, 300);

    const member = await client.rest.get(`/guilds/${guildId}/members/${targetId}`).catch(() => null);
    if (!member) return reply(Embed.warning('That person isn\'t in this server.', TITLE));
    if (!(isBotOwner(executorId) || await isRealOwner(guildId, executorId)) && !(await canActOnLive(client, guildId, executorId, targetId))) {
      return reply(Embed.denied('You can\'t strike someone with an equal or higher rank.'));
    }

    const r = await reportOffence(client, {
      guildId, userId: targetId, username: member.user?.username, member,
      source: 'strike', reason: reason ? `${reason} (by ${message.author.username})` : `By ${message.author.username}`,
      channelId: message.channelId, counter, points, by: executorId,
    });
    if (r.staff) return reply(Embed.warning('Staff can\'t be struck. The punishment system never acts on staff.', TITLE));
    const res = r.results[0];
    if (!res) return reply(Embed.info(`<@${targetId}> is exempt from **${counter.name}**, so nothing was added.`, TITLE));

    const lines = [`${res.test ? '🧪 **Test mode:** ' : ''}<@${targetId}> is at **${res.after}** on **${counter.name}** (was ${res.before}). Offence #${res.offenceId}.`];
    if (res.step) lines.push('', `**Step at ${res.step}:**`, ...res.done.map(d => `- ${d}`));
    else lines.push('-# No step reached.');
    return reply((res.done.some(d => d.startsWith('⚠️')) ? Embed.warning : Embed.success)(lines.join('\n'), TITLE));
  },
};
