import { Embed } from '../../config/embeds.js';
import { setPrefix, prefixProblem } from '../../handlers/guildSettings.js';
import { Permissions } from '../../config/guildPermissions.js';

export default {
  name: 'prefix',
  description: 'Change what Bloo\'s commands start with, or reset it to b!.',
  example: '{prefix}prefix ?\n{prefix}prefix reset',
  usage: '{prefix}prefix <new prefix>\n{prefix}prefix reset',
  requiredPermission: Permissions.KICK_MEMBERS,

  cooldown: 5,

  async execute({ message, args, prefix }) {
    const guildId = message.guildId;

    if (!args[0]) {
      return message.reply({ embeds: [Embed.info(`Current prefix: \`${prefix}\``).toJSON()] });
    }

    const newPrefix = args[0] === 'reset' ? (process.env.PREFIX ?? 'b!') : args[0];

    const problem = prefixProblem(newPrefix);
    if (problem) {
      return message.reply({ embeds: [Embed.warning(problem).toJSON()] });
    }

    setPrefix(guildId, newPrefix);
    await message.reply({ embeds: [Embed.success(`Prefix updated to \`${newPrefix}\``).toJSON()] });
  },
};
