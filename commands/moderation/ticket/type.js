// ─── !ticket type <keyword> ─────────────────────────────────────────────────
// Manually recategorize the current (open) ticket to a different, already-
// configured option, e.g. a Support ticket that's actually a Partner
// inquiry. Must be run inside the ticket's own channel. Staff-only (same
// access rule as !ticket close/handleCloseReaction), the target category
// must already exist, this never creates one on the fly.

import { Embed } from '../../../config/embeds.js';
import { resolveAccess } from '../../../handlers/commandPermissions.js';
import { Permissions } from '../../../config/guildPermissions.js';
import {
  getTicketOptions, normalizeKeyword, recategorizeTicket,
} from '../../../handlers/ticketSystem/index.js';
import { ticketFromArgs } from './name.js';

function categorySlugFromCaseId(caseId) {
  const match = String(caseId ?? '').match(/^Ticket-([A-Za-z0-9]+)-\d+$/);
  return match ? match[1].toLowerCase() : null;
}

export async function handleType({ message, client, guildId, prefix, rest: args }) {
  const PREFIX = prefix ?? process.env.PREFIX ?? 'b!';

  // Inside the ticket, or by case ID from anywhere (closed tickets too: then
  // only the record changes, there's no channel to move).
  const { ticket, words: rest } = ticketFromArgs(guildId, message.channelId, args);
  if (!ticket || !['open', 'closed'].includes(ticket.status)) {
    await message.reply({ embeds: [Embed.warning(`Use this inside a ticket, or give its case ID first: \`${PREFIX}ticket type support-0068 partner\`.`).toJSON()] }).catch(() => {});
    return;
  }

  const allowed = await resolveAccess(client, guildId, message.author.id, 'ticket.type', Permissions.KICK_MEMBERS);
  if (!allowed) {
    await message.reply({ embeds: [Embed.denied('Staff only.').toJSON()] }).catch(() => {});
    return;
  }

  const options = getTicketOptions(guildId);
  const input = rest.join(' ').trim().toLowerCase();

  if (!input) {
    await message.reply({ embeds: [Embed.info(
      options.length
        ? options.map(o => `${o.emoji} **${o.label}** \`${normalizeKeyword(o.keyword, o.label)}\``).join('\n')
        : 'No categories configured yet.',
      `Usage: ${PREFIX}ticket type <keyword>`
    ).toJSON()] }).catch(() => {});
    return;
  }

  const matchedOption = options.find(o =>
    normalizeKeyword(o.keyword, o.label) === input ||
    o.label.toLowerCase() === input ||
    o.emoji === input
  );
  if (!matchedOption) {
    await message.reply({ embeds: [Embed.warning(
      `No ticket category matches \`${input}\`.\nExisting categories: ${options.map(o => normalizeKeyword(o.keyword, o.label)).join(', ') || 'none configured'}`
    ).toJSON()] }).catch(() => {});
    return;
  }

  const currentSlug = categorySlugFromCaseId(ticket.case_id);
  if (normalizeKeyword(matchedOption.keyword, matchedOption.label) === currentSlug) {
    await message.reply({ embeds: [Embed.info(`This ticket is already categorized as **${matchedOption.label}**.`).toJSON()] }).catch(() => {});
    return;
  }

  const result = await recategorizeTicket(client, guildId, ticket, matchedOption);
  if (result.reason === 'already-has-type') {
    const where = result.existing?.channel_id ? ` <#${result.existing.channel_id}>` : '';
    await message.reply({ embeds: [Embed.warning(
      `This member already has an open ${matchedOption.label} ticket${where}, and they can only have one of each type. Close that one first, or keep talking there.`
    ).toJSON()] }).catch(() => {});
    return;
  }
  if (!result.ok) {
    await message.reply({ embeds: [Embed.danger('Could not recategorize this ticket.').toJSON()] }).catch(() => {});
    return;
  }

  await message.reply({ embeds: [Embed.success(
    `Case \`${result.newCaseId}\` (was \`${result.oldCaseId}\`).${result.recordOnly ? ' The ticket is closed, so only its record changed.' : ''}`,
    `🔀 Recategorized to ${matchedOption.label}`
  ).toJSON()] }).catch(() => {});
}
