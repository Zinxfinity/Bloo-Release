// ============================================================
//  commands/general/quote.js
//  Category : General  |  Access 0  |  Rank 0 (public)
//
//  Draws a message as a quote card: the author's picture on one side and
//  their words on the other, styled the way the server set it up
//  (b!quotecard, or the dashboard's Quote Cards page). Servers can choose
//  the old embed instead, and `embed` or `card` at the end picks one for
//  a single quote.
//
//  !quote <messageId> [#channel] [card|embed]
//  !quote            (as a reply to the message)
// ============================================================

import { EmbedBuilder } from '@fluxerjs/core';
import { Embed, COLORS } from '../../config/embeds.js';
import { messageLink, avatarUrl } from '../../config/instance.js';
import { getQuoteCardConfig, renderQuoteCard, cardText } from '../../handlers/quoteCard.js';
import { missingPermissions } from '../../utils/channelPermissions.js';
import { Permissions } from '../../config/guildPermissions.js';

const ID = /^\d{17,20}$/;

export default {
  name: 'quote',
  aliases: ['q'],
  description: "Turn a message into a quote card with the author's picture, styled the way this server chose. Reply to a message with it, or give the message ID.",
  usage: '{prefix}quote <messageId> [#channel] [card | embed]\n{prefix}quote   (as a reply to the message)',
  example: '{prefix}quote 1234567890123456789\n{prefix}quote 1234567890123456789 #general\n{prefix}quote 1234567890123456789 embed',
  category: 'general',

  requiredPermission: null,

  cooldown: 5,

  async execute({ message, args, client, prefix }) {
    const PREFIX = prefix ?? process.env.PREFIX ?? 'b!';
    const words = [...args];
    const forced = ['card', 'embed'].includes(words.at(-1)?.toLowerCase()) ? words.pop().toLowerCase() : null;

    // The message: an ID, or the one this command replies to.
    const ref = message.messageReference;
    let messageId = ID.test(words[0] ?? '') ? words[0] : null;
    let channelArg = messageId ? words[1] : null;
    let targetChannelId = message.channelId;
    if (!messageId && ref?.messageId) { messageId = ref.messageId; targetChannelId = ref.channelId ?? message.channelId; }
    const channelId = channelArg?.match(/^<#(\d+)>$/)?.[1] ?? (ID.test(channelArg ?? '') ? channelArg : null);
    if (channelId) targetChannelId = channelId;

    if (!messageId) {
      await message.reply({ embeds: [Embed.warning('Which message?')
        .setDescription(`Reply to a message with \`${PREFIX}quote\`, or give its ID: \`${PREFIX}quote <messageId>\`.\n-# Right-click (or long-press) a message and select **Copy Message ID**.`).toJSON()] });
      return;
    }

    // Only channels in this server (Gate 5 refuses other servers' channels),
    // and only ones the person can see: Bloo can read private channels, so
    // without this anyone could quote a staff channel by ID.
    if (targetChannelId !== message.channelId) {
      const missing = await missingPermissions(p => client.rest.get(p), message.guildId, targetChannelId, message.author.id, { 'View Channel': Permissions.VIEW_CHANNEL }).catch(() => null);
      if (missing === null || missing.length) {
        await message.reply({ embeds: [Embed.danger('Message Not Found').setDescription(`Could not find message \`${messageId}\` in <#${targetChannelId}>.`).toJSON()] });
        return;
      }
    }
    const quoted = await client.rest.get(`/channels/${targetChannelId}/messages/${messageId}`).catch(() => null);
    if (!quoted) {
      await message.reply({ embeds: [Embed.danger('Message Not Found')
        .setDescription(`Could not find message \`${messageId}\` in <#${targetChannelId}>.` +
          (channelId ? '' : `\n-# If it's in a different channel, add it: \`${PREFIX}quote ${messageId} #channel\``)).toJSON()] });
      return;
    }

    const author = quoted.author ?? {};
    const member = message.guildId ? await client.rest.get(`/guilds/${message.guildId}/members/${author.id}`).catch(() => null) : null;
    const name = member?.nick || author.global_name || author.username || 'Someone';
    const at = quoted.timestamp ? Date.parse(quoted.timestamp) : Date.now();
    const link = messageLink(message.guildId, targetChannelId, quoted.id);
    const cfg = getQuoteCardConfig(message.guildId);
    const format = forced ?? cfg.format;

    if (format === 'card') {
      if (!String(quoted.content ?? '').trim()) {
        await message.reply({ embeds: [Embed.warning("That message has no text to put on a quote card. Add `embed` to quote it as an embed instead.").toJSON()] });
        return;
      }
      // Mentions read as names on the card.
      const names = new Map();
      for (const u of quoted.mentions ?? []) names.set(u.id, u.global_name || u.username);
      const text = cardText(quoted.content, (kind, id) => (kind.startsWith('@') && !kind.includes('&') ? `@${names.get(id) ?? 'someone'}` : kind === '#' ? '#channel' : '@role'));
      const guild = client.guilds?.get?.(message.guildId) ?? client.guilds?.cache?.get?.(message.guildId);
      const corner = cfg.corner === 'server' ? (guild?.name ?? '') : cfg.corner === 'bot'
        ? `${client.user?.username ?? 'Bloo'}${client.user?.discriminator && client.user.discriminator !== '0' ? `#${client.user.discriminator}` : ''}` : '';
      const pic = avatarUrl(author.id, author.avatar, 'png', 512);
      const buf = await renderQuoteCard({ text, name, avatarUrl: pic, at, cornerText: corner, config: cfg }).catch(() => null);
      if (buf) {
        await message.send({
          content: `-# [Jump to the message](${link}) · quoted by ${message.author.username}`,
          files: [{ name: 'quote.png', data: buf }],
          allowedMentions: { parse: [] },
          // The jump link would otherwise unfurl into a Fluxer preview under
          // the card (masen_1#3254). The card is an attachment, so it stays.
          flags: 4, // SuppressEmbeds
        }).catch(() => {});
        return;
      }
      // Images can't be drawn here (no canvas): fall back to the embed.
    }

    const timestamp = Math.floor(at / 1000);
    const embed = new EmbedBuilder()
      .setColor(COLORS.MUTED)
      .setAuthor({ name, iconURL: avatarUrl(author.id, author.avatar) ?? undefined })
      .setDescription(String(quoted.content || '*No text content*').slice(0, 2048))
      .addFields(
        { name: '📍 Source', value: `<#${targetChannelId}>`, inline: true },
        { name: '🕐 Sent',   value: `<t:${timestamp}:F>`,      inline: true },
        { name: '🔗 Jump',   value: `[Click to jump](${link})`, inline: true },
      )
      .setFooter({ text: `Quoted by ${message.author.username}` })
      .setTimestamp();

    // Include first image attachment if present. Not a spoilered or
    // explicit-flagged one (flags 8 and 16): an embed image can't be blurred.
    const image = (quoted.attachments ?? []).find(a =>
      (a.content_type ?? a.contentType)?.startsWith('image/') && !((a.flags ?? 0) & 24) && !/^SPOILER_/i.test(a.filename ?? ''));
    if (image) embed.setImage(image.url);

    await message.send({ embeds: [embed.toJSON()], allowedMentions: { parse: [] } }).catch(() => {});
  },
};
