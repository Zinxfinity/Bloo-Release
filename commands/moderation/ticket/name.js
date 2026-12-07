// ─── !ticket name <title> ───────────────────────────────────────────────────
// Gives a ticket a title, e.g. once a partner is accepted:
//   b!ticket name CoolBot              inside the ticket: partner-0032 -> partner-coolbot
//   b!ticket name clear                back to the number
//   b!ticket name partner-0032 CoolBot from anywhere, by case ID (closed tickets too)
// An open ticket's channel is renamed to match; a closed ticket only has its
// record changed. Staff only, same rule as !ticket type. The dashboard's
// Tickets page does the same (dashboard/routes/tickets.js).

import { Embed } from '../../../config/embeds.js';
import { resolveAccess } from '../../../handlers/commandPermissions.js';
import { Permissions } from '../../../config/guildPermissions.js';
import { getTicketByChannel, getTicketByCase, setTicketTitle, cleanTitle, TITLE_MAX } from '../../../handlers/ticketSystem/index.js';

const CASE_ID = /^(?:ticket-)?[a-z0-9]+-\d{4,}$/i;

// The ticket a command is about: a case ID as the first word, or the ticket
// channel it was typed in. Returns { ticket, words } (the remaining words).
export function ticketFromArgs(guildId, channelId, words) {
  if (words[0] && CASE_ID.test(words[0])) {
    // "Ticket-Partner-0032", "ticket-partner-0032" and "partner-0032" all work.
    const t = getTicketByCase(guildId, words[0]) ?? getTicketByCase(guildId, words[0].replace(/^ticket-/i, ''));
    if (t) return { ticket: t, words: words.slice(1) };
  }
  const here = getTicketByChannel(channelId);
  return { ticket: here && here.guild_id === guildId ? here : null, words };
}

export async function handleName({ message, client, guildId, prefix, rest }) {
  const P = prefix ?? process.env.PREFIX ?? 'b!';
  const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});

  if (!await resolveAccess(client, guildId, message.author.id, 'ticket.name', Permissions.KICK_MEMBERS)) {
    return reply(Embed.denied('Staff only.'));
  }
  const { ticket, words } = ticketFromArgs(guildId, message.channelId, rest);
  if (!ticket) {
    return reply(Embed.warning(`Use this inside a ticket, or give its case ID first: \`${P}ticket name partner-0032 CoolBot\`.`));
  }
  const text = words.join(' ').trim();
  if (!text) {
    return reply(Embed.info(
      `${ticket.title ? `Title: **${ticket.title}**` : 'No title yet.'}\n\`${P}ticket name <title>\` to set it (up to ${TITLE_MAX} characters), \`${P}ticket name clear\` to go back to the number.`,
      `🏷️ ${ticket.case_id}`));
  }
  const title = /^(clear|reset|none|remove)$/i.test(text) ? null : cleanTitle(text);
  const res = await setTicketTitle(client, guildId, ticket, title);
  if (!res.changed) return reply(Embed.info(title ? `It's already called **${title}**.` : 'It has no title already.', `🏷️ ${ticket.case_id}`));
  const where = ticket.status === 'open'
    ? (res.renameFailed ? ' Fluxer didn\'t accept the channel rename just now, so Bloo will try again shortly.' : ' The channel has been renamed to match.')
    : ' The ticket is closed, so only its record changed.';
  return reply(Embed.success(`${title ? `Title set to **${title}**.` : 'Title cleared.'}${where}`, `🏷️ ${ticket.case_id}`));
}

// b!ticket sync: catch up channel names and records now, for this server.
export async function handleSync({ message, client, guildId }) {
  const { syncTicketTitles } = await import('../../../handlers/ticketSystem/index.js');
  const r = await syncTicketTitles(client, { guildId });
  return message.reply({ embeds: [Embed.success(
    `Checked ${r.checked} open ticket${r.checked === 1 ? '' : 's'}. ${r.renamed} channel${r.renamed === 1 ? '' : 's'} renamed to match the record, ${r.fromChannel} record${r.fromChannel === 1 ? '' : 's'} updated from a channel name${r.failed ? `, ${r.failed} couldn't be fixed (Bloo will retry)` : ''}.`,
    '🔄 Ticket names synced').toJSON()] }).catch(() => {});
}
