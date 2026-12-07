// ============================================================
//  commands/utility/sticky.js
//  Requires Manage Messages (default)
//
//  Sticky messages: a message Bloo keeps at the bottom of a channel by
//  posting it again after people talk (asked for by Aplyet#5424 and
//  gatomutualista#3860). The channel is
//  optional and defaults to the one you're in.
//
//    !sticky set [#channel] <text>
//    !sticky embed [#channel] <saved embed id>
//    !sticky remove [#channel]
//    !sticky delay [#channel] <5-60 seconds>
//    !sticky pause|resume [#channel]
//    !sticky list
//
//  Same data as the dashboard's Sticky Messages page
//  (handlers/stickyMessages.js).
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { isChannelInGuild } from '../../utils/channelGuard.js';
import {
  StickyError, MAX_PER_GUILD, MAX_CONTENT, MIN_DELAY_S, MAX_DELAY_S, setSticky, removeSticky,
  setStickyPaused, setStickyDelay, listStickies, getSticky, bumpSticky,
} from '../../handlers/stickyMessages.js';

const CHANNEL = /^(?:<#(\d{15,22})>|(\d{15,22}))$/;

function preview(row) {
  if (row.embed_id) return `Saved embed #${row.embed_id}`;
  const t = String(row.content ?? '').replace(/\s+/g, ' ');
  return t.length > 80 ? `${t.slice(0, 80)}…` : t;
}

export default {
  name: 'sticky',
  aliases: ['stickymessage', 'stick'],
  description: 'Keep a message at the bottom of a channel. Bloo posts it again after people talk.',
  example: '{prefix}sticky set #rules Read the pinned rules before posting.\n{prefix}sticky embed #support 4\n{prefix}sticky delay #rules 30s\n{prefix}sticky list\n{prefix}sticky remove #rules',
  usage: '{prefix}sticky set [#channel] <text>\n{prefix}sticky embed [#channel] <saved embed id>\n{prefix}sticky delay [#channel] <5-60 seconds>\n{prefix}sticky remove [#channel]\n{prefix}sticky pause|resume [#channel]\n{prefix}sticky list',
  category: 'utility',
  requiredPermission: Permissions.MANAGE_MESSAGES,

  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const guildId = message.guildId;
    const sub = (args[0] ?? 'list').toLowerCase();
    const reply = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});

    if (sub === 'list') {
      const rows = listStickies(guildId);
      if (!rows.length) {
        return reply(Embed.info(`No sticky messages yet. Add one with \`${prefix}sticky set #channel <text>\`.`, 'Sticky Messages'));
      }
      return reply(Embed.info(rows.map(r =>
        `<#${r.channel_id}>: ${preview(r)}\n-# Reposts after ${r.delay_s}s of quiet${r.paused ? `\n-# ⏸ Paused: ${r.paused_reason ?? 'by staff'}. \`${prefix}sticky resume <#${r.channel_id}>\`` : ''}`,
      ).join('\n') + `\n\n-# ${rows.length} of ${MAX_PER_GUILD} used.`, 'Sticky Messages'));
    }

    // The channel is optional: a #channel (or ID) right after the subcommand.
    let channelId = message.channelId;
    let rest = args.slice(1);
    const m = CHANNEL.exec(rest[0] ?? '');
    if (m) {
      channelId = m[1] ?? m[2];
      rest = rest.slice(1);
      if (!await isChannelInGuild(client, guildId, channelId)) {
        return reply(Embed.warning('That channel isn\'t in this server.'));
      }
    }

    try {
      if (sub === 'set' || sub === 'add') {
        // Raw text, so line breaks survive: everything after the
        // subcommand and the optional channel.
        let text = String(message.content ?? '').replace(/^\s*\S+\s+\S+\s*/, '');
        if (m) text = text.replace(/^\S+\s*/, '');
        if (!text.trim()) {
          return reply(Embed.warning(`Usage: \`${prefix}sticky set [#channel] <text>\` (up to ${MAX_CONTENT} characters).`));
        }
        const existed = !!getSticky(guildId, channelId);
        setSticky(guildId, channelId, { content: text }, message.author.id);
        await reply(Embed.success(`${existed ? 'Updated the' : 'Added a'} sticky message in <#${channelId}>. It'll stay at the bottom from now on.`));
        bumpSticky(client, channelId);
        return;
      }

      if (sub === 'embed') {
        const id = Number(String(rest[0] ?? '').replace(/^#/, ''));
        if (!Number.isInteger(id) || id < 1) {
          return reply(Embed.warning(`Usage: \`${prefix}sticky embed [#channel] <saved embed id>\`. See your saved embeds with \`${prefix}embed list\`.`));
        }
        const existed = !!getSticky(guildId, channelId);
        setSticky(guildId, channelId, { embedId: id }, message.author.id);
        await reply(Embed.success(`${existed ? 'Updated the' : 'Added a'} sticky message in <#${channelId}>, using saved embed #${id}. Edits to that embed show the next time it's posted.`));
        bumpSticky(client, channelId);
        return;
      }

      if (sub === 'remove' || sub === 'delete' || sub === 'off') {
        await removeSticky(client, guildId, channelId);
        return reply(Embed.success(`Removed the sticky message in <#${channelId}>.`));
      }

      if (sub === 'delay' || sub === 'timer' || sub === 'wait') {
        if (!rest[0]) {
          return reply(Embed.warning(`Usage: \`${prefix}sticky delay [#channel] <${MIN_DELAY_S}-${MAX_DELAY_S} seconds>\`, like \`${prefix}sticky delay 30s\`. It's how long the channel has to be quiet before Bloo posts the sticky again.`));
        }
        const row = setStickyDelay(guildId, channelId, rest.join(' '));
        return reply(Embed.success(`The sticky in <#${channelId}> now waits for **${row.delay_s} seconds** of quiet before it's posted again.`));
      }

      if (sub === 'pause' || sub === 'resume') {
        setStickyPaused(guildId, channelId, sub === 'pause');
        await reply(Embed.success(sub === 'pause'
          ? `Paused the sticky message in <#${channelId}>. Its last copy stays where it is.`
          : `Resumed the sticky message in <#${channelId}>.`));
        if (sub === 'resume') bumpSticky(client, channelId);
        return;
      }
    } catch (err) {
      if (err instanceof StickyError) return reply(Embed.warning(err.message));
      throw err;
    }

    return reply(Embed.warning(`Use \`set\`, \`embed\`, \`delay\`, \`remove\`, \`pause\`, \`resume\` or \`list\`. Examples: \`${prefix}help sticky\`.`));
  },
};
