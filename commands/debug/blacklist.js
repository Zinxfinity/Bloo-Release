// ============================================================
//  commands/debug/blacklist.js
//  Category : Debug  |  Access: Bot Owner only
//
//  Turns Bloo off for a server and its owner, for abuse like using a custom
//  profile to impersonate someone. Anyone using a Bloo command there is told
//  the reason. Settings are kept, so lifting it restores everything.
//
//  !blacklist add <serverId> <reason>     , preview: who and what it affects
//  !blacklist confirm <serverId> <reason> , does it, and resets custom profiles
//  !blacklist remove <serverId>           , lift it (also lifts the owner)
//  !blacklist check <serverId>
//  !blacklist list
// ============================================================

import { Embed } from '../../config/embeds.js';
import {
  addToBlacklist, removeFromBlacklist, listBlacklist, blacklistReason, getBlacklistEntry,
  knownOwnerOf, serversOwnedBy,
} from '../../handlers/guildBlacklist.js';
import { resetBotProfile, hasCustomProfile, botPatcher } from '../../handlers/botProfile.js';
import { isBotOwner } from '../../handlers/staffSystem.js';

const SERVER_ID = /^\d{15,22}$/;

async function ownerOf(client, guildId) {
  const cached = client.guilds.cache.get(guildId);
  const known = cached?.ownerId ?? cached?.owner_id ?? knownOwnerOf(guildId);
  if (known) return known;
  const g = await client.rest.get(`/guilds/${guildId}`).catch(() => null);
  return g?.owner_id ?? null;
}

const serverLabel = (client, id) => {
  const name = client.guilds.cache.get(id)?.name;
  return name ? `**${name}** (\`${id}\`)` : `\`${id}\``;
};

export default {
  name: 'blacklist',
  aliases: ['serverblacklist'],
  description: 'Bot Owner only, turn Bloo off for a server and its owner, with a reason members are shown.',
  usage: '{prefix}blacklist add <serverId> <reason>\n{prefix}blacklist confirm <serverId> <reason>\n{prefix}blacklist remove <serverId>\n{prefix}blacklist check <serverId>\n{prefix}blacklist list',
  category: 'debug',
  requiredPermission: 'BOT_OWNER',
  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const PREFIX = prefix ?? process.env.PREFIX ?? 'b!';
    const reply  = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const sub    = args[0]?.toLowerCase();

    if (sub === 'list') {
      const rows = listBlacklist();
      if (!rows.length) return reply(Embed.info('Nothing is blacklisted.', 'Blacklist'));
      const lines = rows.slice(0, 25).map(r => `${serverLabel(client, r.guild_id)}${r.owner_id ? `, owner \`${r.owner_id}\`` : ''}: ${r.reason.slice(0, 120)}`);
      return reply(Embed.info(lines.join('\n') + (rows.length > 25 ? `\n…and ${rows.length - 25} more.` : ''), 'Blacklist'));
    }

    const guildId = args[1];
    if (!['add', 'confirm', 'remove', 'check'].includes(sub) || !SERVER_ID.test(guildId ?? '')) {
      return reply(Embed.warning(`Usage:\n\`${PREFIX}blacklist add <serverId> <reason>\`\n\`${PREFIX}blacklist remove <serverId>\`\n\`${PREFIX}blacklist check <serverId>\`\n\`${PREFIX}blacklist list\``));
    }

    if (sub === 'check') {
      const reason = blacklistReason(guildId);
      if (!reason) return reply(Embed.info(`${serverLabel(client, guildId)} isn't blacklisted.`, 'Blacklist'));
      const direct = getBlacklistEntry(guildId);
      return reply(Embed.warning(`${serverLabel(client, guildId)} is blacklisted${direct ? '' : ' because of its owner'}.\nReason: ${reason}`, 'Blacklist'));
    }

    if (sub === 'remove') {
      if (!removeFromBlacklist(guildId)) {
        const viaOwner = blacklistReason(guildId);
        return reply(Embed.warning(viaOwner
          ? `That server is only blocked because of its owner. Lift the server they were originally blacklisted for. \`${PREFIX}blacklist list\` shows it.`
          : 'That server isn\'t blacklisted.'));
      }
      return reply(Embed.success(`Lifted for ${serverLabel(client, guildId)} and its owner. Bloo works there again with its settings as they were. Custom profiles were reset and stay reset.`));
    }

    const reason = args.slice(2).join(' ').trim();
    if (!reason) return reply(Embed.warning(`Give a reason. Members who use a Bloo command there are shown it: \`${PREFIX}blacklist add ${guildId} <reason>\``));
    if (reason.length > 500) return reply(Embed.warning('Keep the reason under 500 characters.'));

    const ownerId = await ownerOf(client, guildId);
    if (ownerId && isBotOwner(ownerId)) return reply(Embed.warning('That server is owned by a Bot Owner, so this was stopped.'));

    const others = ownerId ? serversOwnedBy(ownerId).filter(id => id !== guildId) : [];

    if (sub === 'add') {
      return reply(Embed.warning(
        `Bloo will stop working in ${serverLabel(client, guildId)}: commands, automod, logs, XP, tickets, feeds, giveaways and the dashboard. Its custom profile will be reset.\n\n` +
        (ownerId
          ? `Owner <@${ownerId}> (\`${ownerId}\`) is blacklisted too${others.length ? `, which also stops **${others.length}** other server(s) they own:\n${others.slice(0, 10).map(id => serverLabel(client, id)).join('\n')}` : ', including any server they own later'}.\n\n`
          : '**The owner couldn\'t be found, so only this server is covered.**\n\n') +
        `Reason shown to members: ${reason}\n\n` +
        `To go ahead: \`${PREFIX}blacklist confirm ${guildId} ${reason}\``,
        'Blacklist: Confirmation Required',
      ));
    }

    addToBlacklist(guildId, ownerId, reason, message.author.id);

    // Undo any impersonation straight away. Bloo stays in the server, so this
    // is the part that actually stops it.
    const failed = [];
    for (const id of [guildId, ...others]) {
      if (!hasCustomProfile(id)) continue;
      await resetBotProfile(botPatcher(client, id), id, message.author.id, 'blacklist', { force: true })
        .catch(err => failed.push(`${id}: ${err.message}`));
    }

    const covered = others.length ? ` and ${others.length} other server(s) the owner runs` : '';
    return reply(failed.length
      ? Embed.warning(`Blacklisted ${serverLabel(client, guildId)}${covered}, but **these profiles couldn't be reset**, so they still show:\n${failed.join('\n').slice(0, 1500)}`, 'Blacklist')
      : Embed.success(`Blacklisted ${serverLabel(client, guildId)}${covered}. Custom profiles were reset.`));
  },
};
