import { Embed }        from '../../config/embeds.js';
import { getTicketByChannel, closeTicketWithNotice, canCloseTicket, closeRequirementText } from '../../handlers/ticketSystem/index.js';
import { takeCloseTag } from '../../handlers/ticketSystem/closeTags.js';

export default {
  name: 'close',
  aliases: ['closeticket'],
  description: 'Close the ticket you\'re in, optionally with a tag like re (Resolved) or dup (Duplicate).',
  example: '{prefix}close\n{prefix}close Sorted, thanks for reaching out\n{prefix}close re Sorted, thanks\n{prefix}close dup See ticket 0031',
  usage: '{prefix}close [tag] [reason]',

  requiredPermission: null,
  internalAccess: true, // checks the opener, support role and close requirement itself

  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const PREFIX     = prefix ?? process.env.PREFIX ?? 'b!';
    const guildId    = message.guildId;
    const channelId  = message.channelId;

    const ticket = getTicketByChannel(channelId);

    if (!ticket) {
      await message.reply({ embeds: [Embed.info('Not a Ticket')
        .setDescription(
          'This is not a ticket channel.\n\n' +
          `-# If the channel was deleted, staff can run \`${PREFIX}ticket close <caseId> [reason]\` to close by case ID.`
        ).toJSON()] }).catch(() => {});
      return;
    }

    if (ticket.status === 'closed') {
      await message.reply({ embeds: [Embed.info('Already Closed').setDescription('This ticket is already closed.').toJSON()] }).catch(() => {});
      return;
    }

    if (!await canCloseTicket(client, guildId, ticket, message.author.id)) {
      await message.reply({ embeds: [Embed.denied("Can't close this ticket")
        .setDescription(closeRequirementText(guildId, ticket))
        .toJSON()], allowedMentions: { parse: [] } });
      return;
    }

    // A close tag in front of the reason (b!close re Sorted): closeTags.js.
    const { tag, rest } = takeCloseTag(guildId, args);
    const reason = rest.join(' ') || 'No reason provided';
    // No delay override: closeTicketWithNotice uses the guild's close_delay_seconds,
    // same as !ticket close and the close reaction (this used to force 10s).
    await closeTicketWithNotice(client, guildId, ticket, message.author, reason, { tag: tag?.label ?? null });
  },
};
