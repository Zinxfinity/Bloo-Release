// ============================================================
//  commands/moderation/staffstats.js
//  Category : Moderation  |  Requires Kick Members
//
//  b!staffstats [7|30|90]   what each staff member handled: cases, warnings,
//                           tickets closed and settings changes
//
//  Admins (dashboard Admin tier or the owner) see the whole team; anyone else
//  sees only their own numbers. Same counts as the dashboard's Staff
//  Activity page (handlers/staffStats.js).
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import db from '../../db.js';
import { hasDashTier } from '../../config/dashAccess.js';
import { staffStats, PERIODS } from '../../handlers/staffStats.js';

function line(p) {
  const parts = [];
  if (p.cases) {
    const kinds = [['bans', 'ban'], ['kicks', 'kick'], ['timeouts', 'timeout'], ['notes', 'note']]
      .filter(([k]) => p[k]).map(([k, w]) => `${p[k]} ${p[k] === 1 ? w : `${w}s`}`);
    parts.push(`${p.cases} ${p.cases === 1 ? 'case' : 'cases'}${kinds.length ? ` (${kinds.join(', ')})` : ''}`);
  }
  if (p.warnings) parts.push(`${p.warnings} ${p.warnings === 1 ? 'warning' : 'warnings'}`);
  if (p.tickets) parts.push(`${p.tickets} ${p.tickets === 1 ? 'ticket closed' : 'tickets closed'}`);
  if (p.changes) parts.push(`${p.changes} settings ${p.changes === 1 ? 'change' : 'changes'}`);
  return parts.join(' · ') || 'nothing';
}

export default {
  name: 'staffstats',
  aliases: ['staffactivity', 'modstats'],
  description: 'See what each staff member has handled lately: cases, warnings, tickets closed and settings changes.',
  example: '{prefix}staffstats\n{prefix}staffstats 7\n{prefix}staffstats 90',
  usage: '{prefix}staffstats [7 | 30 | 90]',
  requiredPermission: Permissions.KICK_MEMBERS,
  cooldown: 5,

  async execute({ client, message, args, prefix }) {
    const guildId = message.guildId;
    const days = PERIODS.includes(Number(args[0])) ? Number(args[0]) : 30;
    if (args[0] && !PERIODS.includes(Number(args[0]))) {
      return message.reply({ embeds: [Embed.warning(`Pick 7, 30 or 90 days, like \`${prefix}staffstats 7\`.`).toJSON()] });
    }
    const everyone = await hasDashTier(db, guildId, message.author.id, 'admin');
    const { rows } = staffStats(guildId, days, { onlyUserId: everyone ? null : message.author.id });
    const botId = client?.user?.id;

    if (!rows.length) {
      return message.reply({ embeds: [Embed.info(everyone ? `No staff activity in the last ${days} days.` : `You haven't handled any cases, warnings, tickets or settings changes in the last ${days} days.`, 'Staff activity').toJSON()] });
    }
    const body = rows.slice(0, 20).map((p, i) => `${everyone ? `**${i + 1}.** ` : ''}<@${p.user_id}>${p.user_id === botId ? ' (automatic)' : ''}\n${line(p)} · last <t:${p.last}:R>`).join('\n');
    const note = everyone
      ? `\n\nSettings changes count back 30 days at most. The dashboard's Staff Activity page has the same numbers.`
      : `\n\nOnly Admins see the whole team.`;
    return message.reply({
      embeds: [Embed.info(`${body}${rows.length > 20 ? `\nand ${rows.length - 20} more` : ''}${note}`, `Staff activity, last ${days} days`).toJSON()],
      allowedMentions: { parse: [] },
    });
  },
};
