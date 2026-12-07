// ============================================================
//  commands/utility/tag.js
//  Category : Utility  |  Rank 0 read / Rank 2 write
//
//  !tag <name>                 , trigger a tag
//  !tag add <name> <response>  , create/overwrite  (Mod+)
//  !tag remove <name>          , delete            (Mod+)
//  !tag list                   , list all tags
//  !tag info <name>            , show tag details
//  !tag rename <old> <new>     , rename            (Mod+)
//  !tag random <name> <entries> , one of up to 25 entries at random,
//                                 one per line (or links on one line);
//                                 image links show as a picture (Mod+)
// ============================================================

import { EmbedBuilder } from '@fluxerjs/core';
import { COLORS, Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { resolveAccess } from '../../handlers/commandPermissions.js';
import {
  addTag, removeTag, getTag, listTags, renameTag, addRandomTag, parseRandomLines, tagPayload, TagError, RANDOM_MAX_LINES,
} from '../../handlers/customCommands.js';
import db from '../../db.js';

// Tag names that would collide with this command's own subcommands.
const RESERVED = new Set(['add', 'remove', 'list', 'info', 'rename', 'random']);

export default {
  name: 'tag',
  aliases: ['tags', 'customcmd', 'cc'],
  description: 'Save quick replies anyone can call up by name.',
  example: '{prefix}tag add rules Please read the rules channel before posting.\n{prefix}tag rules\n{prefix}tag random cat https://file.garden/example/cat1.png https://file.garden/example/cat2.jpg\n{prefix}tag info rules\n{prefix}tag rename rules guidelines\n{prefix}tag list\n{prefix}tag remove guidelines',
  usage: '{prefix}tag <name>\n{prefix}tag add <name> <response>\n{prefix}tag random <name> <one entry per line, or links>\n{prefix}tag remove <name>\n{prefix}tag rename <old> <new>\n{prefix}tag info <name>\n{prefix}tag list',
  category: 'utility',

  requiredPermission: null,
  internalAccess: true, // subcommands gate themselves via resolveAccess

  cooldown: 2,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    const userId  = message.author.id;
    const sub     = args[0]?.toLowerCase();

    // ── list ──────────────────────────────────────────────────────────────────
    if (!sub || sub === 'list') {
      const tags = listTags(guildId);
      if (!tags.length) {
        return message.reply({ embeds: [Embed.info('No Tags').setDescription(`No custom tags yet. Use \`${prefix}tag add <name> <response>\` to create one.`).toJSON()] });
      }
      const lines = tags.map(t => `\`${t.name}\`: ${t.uses ?? 0} use${t.uses !== 1 ? 's' : ''}`);
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(COLORS.INFO)
          .setTitle(`🏷️  Custom Tags (${tags.length})`)
          .setDescription(lines.join('\n').slice(0, 4000))
          .setFooter({ text: `Use ${prefix}tag <name> to trigger` })
          .toJSON()],
      });
    }

    // ── info ──────────────────────────────────────────────────────────────────
    if (sub === 'info') {
      const name = args[1]?.toLowerCase();
      if (!name) return message.reply(`Usage: \`${prefix}tag info <name>\``);
      const tag = getTag(guildId, name);
      if (!tag) return message.reply({ embeds: [Embed.danger('Not Found').setDescription(`No tag named \`${name}\`.`).toJSON()] });
      return message.reply({
        embeds: [new EmbedBuilder()
          .setColor(COLORS.INFO)
          .setTitle(`🏷️  Tag: ${tag.name}`)
          .addFields(
            tag.random
              ? { name: `Random: one of ${tag.response.split('\n').filter(Boolean).length}`, value: tag.response.split('\n').filter(Boolean).map((l, i) => `${i + 1}. ${l}`).join('\n').slice(0, 1000), inline: false }
              : { name: 'Response',   value: tag.response.slice(0, 1000), inline: false },
            { name: 'Created by', value: tag.creator_id ? `<@${tag.creator_id}>` : 'Unknown', inline: true },
            { name: 'Uses',       value: String(tag.uses ?? 0), inline: true },
            { name: 'Created',    value: tag.created_at ? `<t:${tag.created_at}:R>` : 'Unknown', inline: true },
          ).toJSON()],
      });
    }

    // ── add ───────────────────────────────────────────────────────────────────
    if (sub === 'add') {
      if (!await resolveAccess(client, guildId, userId, 'tag', Permissions.KICK_MEMBERS)) return message.reply({ embeds: [Embed.denied('Mod or higher required to create tags.').toJSON()] });
      const name     = args[1]?.toLowerCase();
      const response = args.slice(2).join(' ');
      if (!name || !response) return message.reply(`Usage: \`${prefix}tag add <name> <response>\``);
      if (name.length > 32)   return message.reply('Tag name must be 32 characters or fewer.');
      if (response.length > 1000) return message.reply('Tag response must be 1000 characters or fewer.');
      if (RESERVED.has(name) || client.commands.has(name)) return message.reply(`\`${name}\` is a bot command or tag subcommand, pick another name.`);
      addTag(guildId, name, response, userId);
      return message.reply({ embeds: [Embed.success('Tag Created').setDescription(`Tag \`${name}\` saved. Trigger with \`${prefix}${name}\`.`).toJSON()] });
    }

    // ── random ────────────────────────────────────────────────────────────────
    // Entries come from the message as typed, so line breaks survive (args
    // are split on spaces). Suggested by Evlon#8410.
    if (sub === 'random') {
      if (!await resolveAccess(client, guildId, userId, 'tag', Permissions.KICK_MEMBERS)) return message.reply({ embeds: [Embed.denied('Mod or higher required to create tags.').toJSON()] });
      const name = args[1]?.toLowerCase();
      const usage = `Usage: \`${prefix}tag random <name> <entries>\`, one entry per line, or several links on one line. Up to ${RANDOM_MAX_LINES}. Image links (ending .png, .jpg, .gif or .webp) show as a picture; host them somewhere like file.garden.`;
      if (!name) return message.reply(usage);
      if (name.length > 32) return message.reply('Tag name must be 32 characters or fewer.');
      if (RESERVED.has(name) || client.commands.has(name)) return message.reply(`\`${name}\` is a bot command or tag subcommand, pick another name.`);
      const raw = String(message.content ?? '');
      const at = raw.toLowerCase().search(new RegExp(`\\brandom\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`));
      const after = at < 0 ? args.slice(2).join(' ') : raw.slice(at).replace(/^random\s+\S+/i, '');
      let lines;
      try { lines = parseRandomLines(after); } catch (e) {
        if (e instanceof TagError) return message.reply(`${e.message}\n${usage}`);
        throw e;
      }
      addRandomTag(guildId, name, lines, userId);
      const pics = lines.filter(l => /^https:\/\/\S+\.(png|jpe?g|gif|webp)(\?\S*)?$/i.test(l)).length;
      return message.reply({ embeds: [Embed.success('Random Tag Saved').setDescription(
        `\`${name}\` picks one of **${lines.length}** at random${pics ? ` (${pics} picture${pics === 1 ? '' : 's'})` : ''}. Try \`${prefix}${name}\`.` +
        `\n-# \`${prefix}tag info ${name}\` lists them. Running this again replaces the list.`
      ).toJSON()] });
    }

    // ── remove ────────────────────────────────────────────────────────────────
    if (sub === 'remove') {
      if (!await resolveAccess(client, guildId, userId, 'tag', Permissions.KICK_MEMBERS)) return message.reply({ embeds: [Embed.denied('Mod or higher required to remove tags.').toJSON()] });
      const name = args[1]?.toLowerCase();
      if (!name) return message.reply(`Usage: \`${prefix}tag remove <name>\``);
      const removed = removeTag(guildId, name);
      if (!removed) return message.reply({ embeds: [Embed.danger('Not Found').setDescription(`No tag named \`${name}\`.`).toJSON()] });
      return message.reply({ embeds: [Embed.success('Tag Removed').setDescription(`Tag \`${name}\` deleted.`).toJSON()] });
    }

    // ── rename ────────────────────────────────────────────────────────────────
    if (sub === 'rename') {
      if (!await resolveAccess(client, guildId, userId, 'tag', Permissions.KICK_MEMBERS)) return message.reply({ embeds: [Embed.denied('Mod or higher required to rename tags.').toJSON()] });
      const oldName = args[1]?.toLowerCase();
      const newName = args[2]?.toLowerCase();
      if (!oldName || !newName) return message.reply(`Usage: \`${prefix}tag rename <old> <new>\``);
      const tag = getTag(guildId, oldName);
      if (!tag) return message.reply({ embeds: [Embed.danger('Not Found').setDescription(`No tag named \`${oldName}\`.`).toJSON()] });
      if (newName.length > 32) return message.reply('Tag name must be 32 characters or fewer.');
      if (RESERVED.has(newName) || client.commands.has(newName)) return message.reply(`\`${newName}\` is a bot command or tag subcommand, pick another name.`);
      if (!renameTag(guildId, oldName, newName)) return message.reply({ embeds: [Embed.danger('Name Taken').setDescription(`A tag named \`${newName}\` already exists.`).toJSON()] });
      return message.reply({ embeds: [Embed.success('Tag Renamed').setDescription(`\`${oldName}\` → \`${newName}\`.`).toJSON()] });
    }

    // ── direct trigger ────────────────────────────────────────────────────────
    const tag = getTag(guildId, sub);
    if (tag) {
      try {
        db.prepare(`UPDATE custom_commands SET uses = COALESCE(uses, 0) + 1 WHERE guild_id = ? AND trigger = ?`).run(guildId, tag.name);
      } catch { /* uses column may not exist */ }
      return message.send(tagPayload(tag, { userId, username: message.author.username ?? userId, channelId: message.channelId })).catch(() => {});
    }

    return message.reply({ embeds: [Embed.danger('Unknown Tag').setDescription(`No tag named \`${sub}\`. Run \`${prefix}tag list\` to see all.`).toJSON()] });
  },
};
