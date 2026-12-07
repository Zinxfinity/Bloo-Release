// ============================================================
//  commands/utility/botprofile.js
//  Category : Utility  |  Administrator or higher, can't be lowered
//
//  Bloo's profile in this server only.
//
//  !botprofile                     , show the current profile
//  !botprofile nick <text|off>
//  !botprofile avatar <attach|off>
//  !botprofile banner <attach|off>
//  !botprofile bio <text|off>
//  !botprofile color <#hex|off>
//  !botprofile reset               , back to the normal Bloo
// ============================================================

import { Embed, COLORS } from '../../config/embeds.js';
import { EmbedBuilder } from '@fluxerjs/core';
import { Permissions } from '../../config/guildPermissions.js';
import { hasPermissionLive } from '../../handlers/commandPermissions.js';
import { isRealOwner, isBotOwner } from '../../handlers/staffSystem.js';
import {
  getBotProfile, updateBotProfile, resetBotProfile, prepareImage, parseAccent, accentToHex,
  botPatcher, ProfileError, PROFILE_LIMITS,
} from '../../handlers/botProfile.js';

// b!permissions can lower most commands, so the gate in commandHandler isn't
// enough here. A nickname and avatar are what impersonation would use.
async function canEdit(client, guildId, userId) {
  if (isBotOwner(userId)) return true;
  if (await isRealOwner(guildId, userId)) return true;
  return hasPermissionLive(client, guildId, userId, Permissions.ADMINISTRATOR);
}

const firstAttachment = message => (Array.isArray(message.attachments)
  ? message.attachments
  : [...(message.attachments?.values?.() ?? [])])[0];

const isOff = text => ['off', 'none', 'clear', 'remove'].includes(text.toLowerCase());

export default {
  name: 'botprofile',
  aliases: ['bloprofile', 'customizebot'],
  description: 'Give Bloo its own nickname, avatar, banner, bio and colour in this server. Needs Administrator.',
  example: '{prefix}botprofile\n{prefix}botprofile nick Blooper\n{prefix}botprofile bio Your friendly slime\n{prefix}botprofile color #3fa9f5\n{prefix}botprofile reset',
  usage: '{prefix}botprofile\n{prefix}botprofile nick <text|off>\n{prefix}botprofile avatar <attach an image|off>\n{prefix}botprofile banner <attach an image|off>\n{prefix}botprofile bio <text|off>\n{prefix}botprofile color <#hex|off>\n{prefix}botprofile reset',
  category: 'utility',
  requiredPermission: Permissions.ADMINISTRATOR,
  cooldown: 5,

  async execute({ message, args, client, prefix }) {
    const PREFIX  = prefix ?? process.env.PREFIX ?? 'b!';
    const guildId = message.guildId;
    const userId  = message.author.id;
    const reply   = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});

    if (!await canEdit(client, guildId, userId)) return reply(Embed.denied('This needs Administrator or Server Owner.'));

    const sub  = args[0]?.toLowerCase();
    const rest = args.slice(1).join(' ').trim();
    const patch = botPatcher(client, guildId);

    if (!sub) {
      const p = getBotProfile(guildId);
      return reply(new EmbedBuilder()
        .setColor(p.accent_color ?? COLORS.INFO)
        .setTitle('Bloo\'s Profile in This Server')
        .addFields(
          { name: 'Nickname', value: p.nick ?? 'Default', inline: true },
          { name: 'Avatar', value: p.avatar ? 'Custom' : 'Default', inline: true },
          { name: 'Banner', value: p.banner ? 'Custom' : 'Default', inline: true },
          { name: 'Colour', value: accentToHex(p.accent_color) ?? 'Default', inline: true },
          { name: 'Bio', value: p.bio ?? 'Default', inline: false },
        )
        .setFooter({ text: `Change it with ${PREFIX}botprofile nick, avatar, banner, bio or color. ${PREFIX}botprofile reset goes back to normal.` }));
    }

    try {
      if (sub === 'reset') {
        await resetBotProfile(patch, guildId, userId, 'command');
        return reply(Embed.success('Bloo is back to its normal profile in this server.'));
      }

      let changes;
      if (sub === 'avatar' || sub === 'banner') {
        if (isOff(rest)) changes = { [sub]: null };
        else {
          const file = firstAttachment(message);
          if (!file) return reply(Embed.warning(`Attach an image to \`${PREFIX}botprofile ${sub}\`, or use \`${PREFIX}botprofile ${sub} off\`.`));
          changes = { [sub]: await prepareImage(sub, { url: file.url, size: file.size }) };
        }
      } else if (sub === 'nick' || sub === 'nickname' || sub === 'name') {
        if (!rest) return reply(Embed.warning(`Usage: \`${PREFIX}botprofile nick <text|off>\`, up to ${PROFILE_LIMITS.nick} characters.`));
        changes = { nick: isOff(rest) ? null : rest };
      } else if (sub === 'bio') {
        if (!rest) return reply(Embed.warning(`Usage: \`${PREFIX}botprofile bio <text|off>\`, up to ${PROFILE_LIMITS.bio} characters.`));
        changes = { bio: isOff(rest) ? null : rest };
      } else if (sub === 'color' || sub === 'colour') {
        if (!rest) return reply(Embed.warning(`Usage: \`${PREFIX}botprofile color <#hex|off>\``));
        changes = { accent_color: isOff(rest) ? null : parseAccent(rest) };
      } else {
        return reply(Embed.warning(`Usage: \`${PREFIX}botprofile <nick|avatar|banner|bio|color|reset>\``));
      }

      await updateBotProfile(patch, guildId, changes, userId, 'command');
      return reply(Embed.success('Bloo\'s profile is updated in this server. It may take a moment to show.'));
    } catch (err) {
      if (!(err instanceof ProfileError)) throw err;
      return reply(Embed.warning(err.message));
    }
  },
};
