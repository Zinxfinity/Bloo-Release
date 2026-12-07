import { EmbedBuilder } from '@fluxerjs/core';
import { COLORS } from '../../config/embeds.js';

const REACTIONS = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];

export default {
  name: 'poll',
  aliases: [], // not "vote": that's b!vote (FluxerList voting)
  description: 'Make a quick poll. Separate choices with | to give several options.',
  example: '{prefix}poll Pizza or tacos? | Pizza | Tacos\n{prefix}poll Should we start a book club?',
  usage: '{prefix}poll <question> [option1 | option2 | ...]',
  requiredPermission: null,

  cooldown: 10,

  async execute({ message, args, client }) {
    if (!args.length) {
      return message.reply({ content: 'Provide a poll question.' });
    }

    const full     = args.join(' ');
    const parts    = full.split('|').map(p => p.trim()).filter(Boolean);
    const question = parts[0];
    const options  = parts.slice(1);

    if (!question) {
      return message.reply({ content: 'Provide a poll question.' });
    }
    if (options.length > REACTIONS.length) {
      return message.reply({ content: `A poll can have up to ${REACTIONS.length} options.` });
    }

    // Embed titles hold 256 characters. A longer question goes in the
    // description under a plain title, so it still shows in full.
    const title = `📊 ${question}`;
    const long  = title.length > 256;
    const embed = new EmbedBuilder().setColor(COLORS.INFO).setTitle(long ? '📊 Poll' : title);

    const lines = options.length >= 2
      ? options.map((o, i) => `${REACTIONS[i]} ${o}`)
      : ['React with 👍 or 👎'];
    const description = (long ? `**${question}**\n\n` : '') + lines.join('\n');
    if (description.length > 4096) {
      return message.reply({ content: 'That poll is too long. Keep the question and options under 4,000 characters in total.' });
    }
    embed.setDescription(description);

    const msg = await message.send({ embeds: [embed.toJSON()] }).catch(() => null);
    if (!msg) return;

    const reacts = options.length >= 2 ? REACTIONS.slice(0, options.length) : ['👍', '👎'];
    for (const emoji of reacts) {
      try {
        await client.rest.put(
          `/channels/${message.channelId}/messages/${msg.id}/reactions/${encodeURIComponent(emoji)}/@me`
        );
      } catch { /* best effort */ }
    }
  },
};
