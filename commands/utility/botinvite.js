// ============================================================
//  commands/utility/botinvite.js
//  Category : Utility  |  Access 0  |  Rank 0 (public)
//
//  Posts two invite links: the recommended one (Administrator) and a
//  limited one with only the permissions Bloo's features use.
//
//  .env:
//    INVITE_PERMISSIONS=8                       (recommended link, Administrator)
//    INVITE_LIMITED_PERMISSIONS=1100518649046   (limited link; 0 hides it)
//    BOTINVITE_LOCK_SERVER_ID=...               (optional, lock to one server;
//                                                the old INVITE_GUILD_ID still works)
//
//  The limited set is 17 permissions, audited from every Fluxer API call
//  the bot and dashboard make: View Channels, Send Messages, Embed Links,
//  Attach Files, Read Message History, Add Reactions, Use External Emojis,
//  Manage Messages, Manage Channels, Manage Roles, Manage Nicknames,
//  Change Nickname, Manage Webhooks, Kick Members, Ban Members,
//  Moderate Members, View Audit Log. Keep website/docs-src/pages/invite.html
//  and the website's limited links in step if it changes.
// ============================================================

import { EmbedBuilder } from '@fluxerjs/core';
import { COLORS } from '../../config/embeds.js';
import { webAppBase } from '../../config/instance.js';
import { siteUrl } from '../../config/site.js';

export const LIMITED_PERMISSIONS = '1100518649046';

export default {
  name: 'botinvite',
  aliases: ['invite', 'addbot'],
  description: 'Get the invite links to add Bloo to a server.',
  example: '{prefix}botinvite',
  usage: '{prefix}botinvite',
  category: 'utility',

  requiredPermission: null,

  cooldown: 10,

  async execute({ message, client }) {
    // This bot's own application, on whichever instance it runs on. It used
    // to always link the official Bloo, so self-hosted copies invited the
    // wrong bot.
    const clientId     = (process.env.FLUXER_CLIENT_ID || '').trim() || client.user?.id;
    const permissions  = (process.env.INVITE_PERMISSIONS || '').trim() || '8';
    const limited      = (process.env.INVITE_LIMITED_PERMISSIONS ?? '').trim() || LIMITED_PERMISSIONS;
    // INVITE_GUILD_ID is the old name, read like the support server's ID.
    const lockId       = (process.env.BOTINVITE_LOCK_SERVER_ID || process.env.INVITE_GUILD_ID || '').trim();
    const guildIdParam = lockId ? `&guild_id=${lockId}&disable_guild_select=true` : '';

    const link = perms => `${webAppBase()}/oauth2/authorize?client_id=${clientId}&scope=bot&permissions=${perms}${guildIdParam}`;
    const name = client.user?.username ?? 'this bot';

    const lines = [`**[Invite with Administrator](${link(permissions)})** (recommended)`];
    if (limited !== '0') {
      lines.push(`[Invite with limited permissions](${link(limited)})`);
      lines.push('');
      lines.push(`Administrator lets ${name} work in every channel, including private ones, and create staff roles from the dashboard. The limited link gives only the permissions ${name}'s features use, so a few things need extra setup.`);
      lines.push(`[What each link allows](${siteUrl()}/docs/invite/)`);
    }

    const embed = new EmbedBuilder()
      .setColor(COLORS.INFO)
      .setTitle(`➕  Add ${name} to your server`)
      .setDescription(lines.join('\n'))
      .setThumbnail(client.user?.displayAvatarURL?.() ?? null)
      .setFooter({ text: `Requested by ${message.author.username}` })
      .setTimestamp();

    await message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
  },
};
