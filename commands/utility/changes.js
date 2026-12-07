// ============================================================
//  commands/utility/changes.js
//  Category : Utility  |  Requires Manage Server
//
//  b!changes                 the last 10 settings changes made on the dashboard
//  b!changes <area>          only one area (automod, welcome, xp ...)
//  b!changes undo <id>       put a change back
//
//  Same history and undo as the dashboard's Change History page
//  (handlers/configHistory.js). Kept for 30 days.
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import db from '../../db.js';
import { AREAS, areaById } from '../../config/configAreas.js';
import { listChanges, revertChange, getChange, describeChange, UndoError } from '../../handlers/configHistory.js';
import { isRealOwner, isBotOwner } from '../../handlers/staffSystem.js';

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

export default {
  name: 'changes',
  aliases: ['changelog-settings', 'settingshistory'], // not "history": that's b!history (mod cases)
  description: 'See the settings changes saved on the dashboard in the last 30 days, and undo one.',
  example: '{prefix}changes\n{prefix}changes automod\n{prefix}changes undo 42',
  usage: '{prefix}changes [area]\n{prefix}changes undo <id>',
  requiredPermission: Permissions.MANAGE_GUILD,
  cooldown: 3,

  async execute({ message, args, prefix }) {
    const guildId = message.guildId;
    const sub = (args[0] ?? '').toLowerCase();

    if (sub === 'undo' || sub === 'revert') {
      const id = Number(args[1]);
      if (!Number.isInteger(id) || id < 1) {
        return message.reply({ embeds: [Embed.warning(`Give the number of the change, for example \`${prefix}changes undo 42\`. \`${prefix}changes\` lists them.`).toJSON()] });
      }
      const change = getChange(db, guildId, id);
      if (!change) return message.reply({ embeds: [Embed.warning(`There's no change #${id} in this server's history. Changes are kept for 30 days.`).toJSON()] });
      // Areas the dashboard keeps to Co-Owner (aliases, command permissions,
      // dashboard access) need the server owner here.
      if (areaById(change.area)?.tier === 'co_owner' && !isBotOwner(message.author.id) && !await isRealOwner(guildId, message.author.id)) {
        return message.reply({ embeds: [Embed.warning(`Only the server owner can undo ${change.area_label} changes.`).toJSON()] });
      }
      try {
        const rec = revertChange(db, { guildId, changeId: id, actorId: message.author.id, prefix });
        const lines = describeChange(change).map(l => `• ${clip(l, 150)}`).join('\n');
        return message.reply({ embeds: [Embed.success(`${change.area_label} is back to how it was before change #${id}.\n${lines}${rec ? `\n\nTo put it back again: \`${prefix}changes undo ${rec.id}\`` : ''}`, 'Change undone').toJSON()] });
      } catch (err) {
        if (err instanceof UndoError) return message.reply({ embeds: [Embed.warning(err.message).toJSON()] });
        throw err;
      }
    }

    let area = null;
    if (sub) {
      area = areaById(sub) ?? AREAS.find(a => a.label.toLowerCase().startsWith(sub)) ?? null;
      if (!area) {
        return message.reply({ embeds: [Embed.warning(`There's no settings area called \`${clip(sub, 40)}\`. Areas: ${AREAS.map(a => `\`${a.id}\``).join(', ')}`).toJSON()] });
      }
    }

    const changes = listChanges(db, guildId, { area: area?.id ?? null, limit: 10 });
    if (!changes.length) {
      return message.reply({ embeds: [Embed.info(`No ${area ? `${area.label} ` : ''}settings changes in the last 30 days. Changes saved on the dashboard show up here.`, 'Change history').toJSON()] });
    }
    const body = changes.map(c => {
      const state = c.reverted_at ? ' (undone)' : c.source === 'revert' ? ' (an undo)' : c.source === 'import' ? ' (imported)' : '';
      const lines = describeChange(c, { max: 2 }).map(l => `  ${clip(l, 110)}`).join('\n');
      return `**#${c.id}** ${c.area_label}${state}, <@${c.actor_id}>, <t:${c.created_at}:R>\n${lines}`;
    }).join('\n');
    return message.reply({
      embeds: [Embed.info(`${clip(body, 3600)}\n\nUndo one with \`${prefix}changes undo <number>\`. The dashboard's Change History page shows every detail.`, area ? `${area.label} changes` : 'Change history').toJSON()],
      allowedMentions: { parse: [] },
    });
  },
};
