// ============================================================
//  commands/moderation/offences.js
//  Requires Kick Members.
//
//  A member's punishment record (handlers/punishments.js): every offence
//  on the server's counters from the last 90 days, with current points.
//  Removing an offence takes it off their count; it doesn't undo a
//  punishment already given. Not released yet: works for bot owners and
//  in test servers.
//
//    !offences @user [counter]
//    !offences remove <id>
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { sourceById } from '../../config/punishSources.js';
import {
  RELEASED, punishmentsOpen, listCounters, getCounter, listOffences, removeOffence, currentPoints,
} from '../../handlers/punishments.js';

const TITLE = 'Offences';
const userOf = a => a?.match(/^<@!?(\d{15,22})>$/)?.[1] ?? (/^\d{15,22}$/.test(a ?? '') ? a : null);

export default {
  name: 'offences',
  aliases: ['offenses', 'record'],
  description: 'See a member\'s punishment record and points on each counter, or take an offence off their count.',
  example: '{prefix}offences @Sam\n{prefix}offences @Sam spam\n{prefix}offences remove 42',
  usage: '{prefix}offences <@user|id> [counter]\n{prefix}offences remove <id>',
  category: 'moderation',
  requiredPermission: Permissions.KICK_MEMBERS,
  hidden: !RELEASED,
  cooldown: 3,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    if (!guildId) return;
    const p = prefix ?? process.env.PREFIX ?? 'b!';
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});

    if (!await punishmentsOpen(guildId, message.author.id)) {
      return reply(Embed.info('The punishment system is still being tested and isn\'t open to every server yet.', TITLE));
    }

    if ((args[0] ?? '').toLowerCase() === 'remove') {
      if (!/^\d+$/.test(args[1] ?? '')) return reply(Embed.warning(`Use \`${p}offences remove <id>\`. The id is the # in their record.`, TITLE));
      return reply(removeOffence(guildId, args[1], message.author.id)
        ? Embed.success(`Offence #${args[1]} no longer counts. Any punishment it already caused stays.`, TITLE)
        : Embed.warning(`There's no offence #${args[1]} here, or it was already removed.`, TITLE));
    }

    const userId = userOf(args[0]);
    if (!userId) return reply(Embed.warning(`Use \`${p}offences @user [counter]\`.`, TITLE));
    let only = null;
    if (args[1]) {
      only = getCounter(guildId, args[1]);
      if (!only) return reply(Embed.warning(`There's no counter called "${args[1]}".`, TITLE));
    }

    const points = (only ? [only] : listCounters(guildId))
      .map(c => ({ c, n: currentPoints(c, guildId, userId) }))
      .filter(x => x.n > 0 || only);
    const rows = listOffences(guildId, userId, { counterId: only?.id ?? null, limit: 20 });

    const lines = [];
    lines.push(points.length ? `**Points now:** ${points.map(x => `${x.c.name} ${x.n}${x.c.test_mode ? ' 🧪' : ''}`).join(' · ')}` : '**Points now:** none');
    lines.push('');
    if (!rows.length) lines.push('No offences in the last 90 days.');
    for (const o of rows) {
      const src = o.source === 'strike' ? `b!strike by <@${o.by_id}>` : (sourceById(o.source)?.label ?? o.source);
      const line = `#${o.id} <t:${o.at}:R> **${o.counter_name ?? 'deleted counter'}** +${o.points} from ${src}${o.step_points ? `, ran step ${o.step_points}` : ''}${o.test ? ' 🧪' : ''}`;
      lines.push(o.removed_at ? `~~${line}~~ removed by <@${o.removed_by}>` : line);
      if (o.reason) lines.push(`-# ${o.reason.slice(0, 120)}`);
    }
    if (rows.length === 20) lines.push('', '-# Showing the latest 20.');
    let text = lines.join('\n');
    if (text.length > 4000) text = `${text.slice(0, 3990)}\n…`;
    const user = await client.rest.get(`/users/${userId}`).catch(() => null);
    return reply(Embed.info(text, `Offences: ${user?.username ?? userId}`));
  },
};
