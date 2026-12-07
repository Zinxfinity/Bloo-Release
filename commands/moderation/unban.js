import { Embed } from '../../config/embeds.js';
import { logAction } from '../../handlers/modLog.js';
import { parseUserMention } from '@fluxerjs/core';
import { Permissions } from '../../config/guildPermissions.js';
import { syncUnbanAcrossGroup } from '../../handlers/banSync.js';
import { clearPendingTempbans } from '../../handlers/warnSystem.js';
import { isNotBannedError } from '../../utils/notBanned.js';
import { explainFluxerError } from '../../utils/fluxerErrors.js';

export default {
  name: 'unban',
  aliases: ['ub'],
  description: 'Unban someone using their user ID.',
  example: '{prefix}unban 1234567890123456789 Appeal accepted',
  usage: '{prefix}unban <userId> [reason]',
  requiredPermission: Permissions.MANAGE_GUILD,

  cooldown: 3,

  async execute({ message, args, prefix, client }) {
    const guildId    = message.guildId;
    const executorId = message.author.id;

    const targetRaw = args[0];
    if (!targetRaw) {
      return message.reply({ embeds: [Embed.warning(`Usage: \`${prefix}unban <userId> [reason]\``).toJSON()] });
    }

    const targetId = parseUserMention(targetRaw) ?? targetRaw.replace(/\D/g, '');
    const reason   = args.slice(1).join(' ') || 'No reason provided.';
    if (!/^\d{15,22}$/.test(targetId)) {
      return message.reply({ embeds: [Embed.warning(`Usage: \`${prefix}unban <userId> [reason]\``).toJSON()] });
    }

    // The ban DM shows the server's ID (for `appeal`), so it gets pasted here.
    if (targetId === guildId) {
      return message.reply({ embeds: [Embed.warning(
        `That's this server's ID, not a member's. Use the banned person's user ID: \`${prefix}unban <userId> [reason]\`. ` +
        `It's in the ban's mod log case.`,
      ).toJSON()] });
    }

    const targetUser = await client.rest.get(`/users/${targetId}`).catch(() => null);
    const targetTag  = targetUser?.username ?? targetId;

    try {
      await client.rest.delete(`/guilds/${guildId}/bans/${targetId}`);
    } catch (err) {
      if (isNotBannedError(err)) {
        clearPendingTempbans(guildId, targetId);
        return message.reply({ embeds: [Embed.warning(
          `**${targetTag}** isn't banned in this server, so there's nothing to unban.` +
          (targetUser ? '' : ' No Fluxer account has that ID either; check you copied the user ID.'),
        ).toJSON()] });
      }
      return message.reply({ embeds: [Embed.danger(`Unban failed: ${explainFluxerError(err)}`).toJSON()] });
    }
    clearPendingTempbans(guildId, targetId);

    const caseNum = await logAction({
      client, guildId, action: 'unban',
      targetId, targetTag,
      executorId, executorTag: message.author.username,
      reason,
    });

    syncUnbanAcrossGroup(client, guildId, targetId).catch(() => {});

    await message.reply({
      embeds: [Embed.success(`Unbanned **${targetTag}** | Case #${caseNum}`).toJSON()],
    });
  },
};
