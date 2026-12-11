// ─── !ticket open @member [type] <reason> ───────────────────────────────────
// Staff open a ticket for a member, e.g. to follow up on a report or talk to
// them privately. The ticket is the member's, as if they'd opened it from the
// panel (same channel, permissions, one-per-type limit and transcript), and
// its first message names the staff member and the reason. The reason is
// required. Kick Members by default, changeable as `ticketopen` with
// b!permissions (SUB_PERMISSIONS in handlers/commandPermissions.js). Same as
// the dashboard's "Open a ticket for a member".

import { Embed } from '../../../config/embeds.js';
import { resolveAccess } from '../../../handlers/commandPermissions.js';
import { Permissions } from '../../../config/guildPermissions.js';
import {
  getTicketOptions, normalizeKeyword, matchTicketOptionPrefix, openTicket, OPEN_REASON_MAX,
} from '../../../handlers/ticketSystem/index.js';

export async function handleOpen({ message, client, guildId, prefix, rest: args }) {
  const PREFIX = prefix ?? process.env.PREFIX ?? 'b!';
  const reply = (embed) => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});

  if (!await resolveAccess(client, guildId, message.author.id, 'ticketopen', Permissions.KICK_MEMBERS)) {
    return reply(Embed.denied('Staff only.'));
  }

  const options = getTicketOptions(guildId);
  const types = options.map(o => `\`${normalizeKeyword(o.keyword, o.label)}\``).join(', ');
  const usage = `\`${PREFIX}ticket open @member ${options.length > 1 ? '<type> ' : ''}<reason>\`` +
    (options.length > 1 ? `\nTypes: ${types}` : '');

  const userId = args[0]?.replace(/\D/g, '');
  if (!userId) return reply(Embed.warning(usage, 'Open a ticket for a member'));
  if (userId === message.author.id) {
    return reply(Embed.warning('That\'s you. Open your own ticket from the panel.'));
  }

  const member = await client.rest.get(`/guilds/${guildId}/members/${userId}`).catch(() => null);
  if (!member?.user) return reply(Embed.warning(`<@${userId}> isn't in this server.`));
  if (member.user.bot) return reply(Embed.warning('Tickets can\'t be opened for bots.'));

  // Type: named first, or the only one there is. With none set up the
  // ticket opens as a plain "Ticket", like the panel would.
  let words = args.slice(1);
  let option = null;
  const match = matchTicketOptionPrefix(options, words);
  if (match) {
    option = match.option;
    words = words.slice(match.used);
  } else if (options.length === 1) {
    option = options[0];
  } else if (options.length > 1) {
    return reply(Embed.warning(`Say which type of ticket first.\n${usage}`, 'Which type?'));
  }

  const reason = words.join(' ').trim();
  if (!reason) return reply(Embed.warning(`Give a reason. The member sees it in the ticket.\n${usage}`, 'Reason needed'));
  if (reason.length > OPEN_REASON_MAX) {
    return reply(Embed.warning(`Keep the reason under ${OPEN_REASON_MAX} characters (that one is ${reason.length}).`));
  }

  const username = member.user.username ?? userId;
  const result = await openTicket(client, guildId, userId, username, option, {
    byId: message.author.id,
    byName: message.author.username,
    reason,
  });

  if (result.ok) {
    return reply(Embed.success(
      `Opened <#${result.channelId}> for <@${userId}> (\`${result.caseId}\`).`,
      '🎫 Ticket opened',
    ));
  }
  if (result.reason === 'already-open') {
    const where = result.existing?.channel_id ? ` <#${result.existing.channel_id}>` : '';
    const kind = option?.label ? `${option.label} ticket` : 'ticket';
    return reply(Embed.warning(
      `<@${userId}> already has an open ${kind}${where}. Talk to them there, or close it first.`,
    ));
  }
  return reply(Embed.danger(
    result.reason === 'channel-create-failed'
      ? `Couldn't create the ticket channel. Check that Bloo can manage channels in the ticket category (\`${PREFIX}ticket status\`).`
      : 'Couldn\'t open the ticket. Try again in a minute.',
  ));
}
