import { EmbedBuilder } from '@fluxerjs/core';
import { COLORS } from '../../config/embeds.js';
import { parseUserMention } from '@fluxerjs/core';
import { avatarUrl as cdnAvatar } from '../../config/instance.js';

export default {
  name: 'avatar',
  aliases: ['av', 'pfp'],
  description: 'Show a member\'s avatar.',
  example: '{prefix}avatar\n{prefix}avatar @Sam',
  usage: '{prefix}avatar [@user|id]',
  requiredPermission: null,

  cooldown: 3,

  async execute({ message, args, client }) {
    const targetId = args[0]
      ? (parseUserMention(args[0]) ?? args[0].replace(/\D/g, ''))
      : message.author.id;

    const user = await client.rest.get(`/users/${targetId}`).catch(() => null);
    if (!user) return message.reply({ content: 'Could not resolve that user.' });

    const avatarUrl = user.avatar
      ? cdnAvatar(user.id, user.avatar, 'png', 512)
      : null;

    const embed = new EmbedBuilder()
      .setColor(COLORS.INFO)
      .setTitle(`${user.username}'s avatar`);

    if (avatarUrl) {
      embed.setImage(avatarUrl);
    } else {
      embed.setDescription('This user has no avatar.');
    }

    await message.reply({ embeds: [embed.toJSON()] });
  },
};
