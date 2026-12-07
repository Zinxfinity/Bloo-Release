// ─── !ticket closetag ──────────────────────────────────────────────────────────
// The tags staff can close a ticket with (b!close re Sorted). Staff only,
// gated by the ticket command's usual check in index.js.
//   closetag                       list them
//   closetag add <word> <name>     add one, or rename one (ready-made too)
//   closetag remove <word>         remove one
//   closetag reset                 ready-made tags back as they came
import { Embed } from '../../../config/embeds.js';
import {
  listCloseTags, setCloseTag, removeCloseTag, resetDefaultCloseTags, CloseTagError, MAX_CUSTOM_TAGS,
} from '../../../handlers/ticketSystem/closeTags.js';

export async function handleCloseTag({ message, prefix, guildId, rest }) {
  const P = prefix ?? process.env.PREFIX ?? 'b!';
  const action = rest[0]?.toLowerCase();
  const reply = embed => message.reply({ embeds: [embed.toJSON()], allowedMentions: { parse: [] } });

  if (['add', 'set', 'rename'].includes(action)) {
    const [, word, ...name] = rest;
    if (!word || !name.length) return reply(Embed.warning(`Usage: \`${P}ticket closetag add <word> <name>\`\nExample: \`${P}ticket closetag add bug Bug fixed\``));
    try {
      const t = setCloseTag(guildId, word, name.join(' '));
      return reply(Embed.success('Close Tag Saved').setDescription(`\`${t.tag}\` closes a ticket as **${t.label}**.\n-# \`${P}close ${t.tag} <reason>\``));
    } catch (e) {
      if (e instanceof CloseTagError) return reply(Embed.warning(e.message));
      throw e;
    }
  }

  if (['remove', 'delete', 'del'].includes(action)) {
    const word = rest[1];
    if (!word) return reply(Embed.warning(`Usage: \`${P}ticket closetag remove <word>\``));
    if (!removeCloseTag(guildId, word)) return reply(Embed.warning(`There is no close tag \`${word.toLowerCase()}\`.`));
    return reply(Embed.success('Close Tag Removed').setDescription(`\`${word.toLowerCase()}\` is gone. Tickets already closed with it keep it.`));
  }

  if (action === 'reset') {
    resetDefaultCloseTags(guildId);
    return reply(Embed.success('Close Tags Reset').setDescription('`re`, `dup`, `nr` and `inv` are back with their usual names. Your own tags stay.'));
  }

  const tags = listCloseTags(guildId);
  return reply(Embed.info('🏷️ Close Tags')
    .setDescription(
      (tags.length ? tags.map(t => `\`${t.tag}\` **${t.label}**${t.builtin ? '' : ' *(yours)*'}`).join('\n') : 'No close tags.') +
      `\n\nPut one in front of the reason: \`${P}close re Sorted, thanks\`. The tag shows on the close message, the transcript and the dashboard.` +
      `\n\n\`${P}ticket closetag add <word> <name>\` add or rename (up to ${MAX_CUSTOM_TAGS} of your own)` +
      `\n\`${P}ticket closetag remove <word>\` · \`${P}ticket closetag reset\``
    ));
}
