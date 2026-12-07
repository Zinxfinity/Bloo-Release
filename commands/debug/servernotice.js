// ============================================================
//  commands/debug/servernotice.js
//  Category : Debug  |  Access: Bot Owner only
//
//  Tell one server about something: a fix we made, or a problem we spotted.
//  It shows on their dashboard, goes to their notification webhook if they
//  have one, and is DMed to the owner.
//
//  !servernotice send <serverId> [type] <title> ;; <message>
//  !servernotice list <serverId>
//  !servernotice clear <serverId> <noticeId>
// ============================================================

import { Embed } from '../../config/embeds.js';
import { sendServerNotice, listServerNotices, clearServerNoticeById, NOTICE_TYPES } from '../../handlers/serverNotices.js';

const SERVER_ID = /^\d{15,22}$/;

export default {
  name: 'servernotice',
  aliases: ['notifyserver'],
  description: 'Bot Owner only, send one server a notice on its dashboard and by DM to its owner.',
  usage: '{prefix}servernotice send <serverId> [type] <title> ;; <message>\n{prefix}servernotice list <serverId>\n{prefix}servernotice clear <serverId> <noticeId>',
  category: 'debug',
  requiredPermission: 'BOT_OWNER',
  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const PREFIX = prefix ?? process.env.PREFIX ?? 'b!';
    const reply  = embed => message.reply({ embeds: [embed.toJSON()] }).catch(() => {});
    const sub    = args[0]?.toLowerCase();
    const guildId = args[1];

    if (!['send', 'list', 'clear'].includes(sub) || !SERVER_ID.test(guildId ?? '')) {
      return reply(Embed.warning(`Usage:\n\`${PREFIX}servernotice send <serverId> [type] <title> ;; <message>\`\n\`${PREFIX}servernotice list <serverId>\`\n\`${PREFIX}servernotice clear <serverId> <noticeId>\`\n\nTypes: ${NOTICE_TYPES.map(t => `\`${t}\``).join(' ')} (default \`update\`). \`warning\`, \`maintenance\` and \`security\` show a critical banner.`));
    }

    if (sub === 'list') {
      const rows = listServerNotices(guildId);
      if (!rows.length) return reply(Embed.info('That server has no active notices.', 'Server Notices'));
      return reply(Embed.info(rows.map(r => `\`${r.id}\` **${r.title}** (${r.type})${r.notice_key ? ', automatic' : ''}`).join('\n'), 'Server Notices'));
    }

    if (sub === 'clear') {
      const id = args[2];
      if (!id) return reply(Embed.warning(`Usage: \`${PREFIX}servernotice clear <serverId> <noticeId>\``));
      return reply(clearServerNoticeById(guildId, id, message.author.id)
        ? Embed.success('Notice taken down.')
        : Embed.warning('No active notice with that ID in that server.'));
    }

    let words = args.slice(2);
    let type = 'update';
    if (NOTICE_TYPES.includes(words[0]?.toLowerCase()) && words[1]) {
      type = words[0].toLowerCase();
      words = words.slice(1);
    }
    const text = words.join(' ').replace(/\\n/g, '\n');
    const sep = text.indexOf(';;');
    const title = sep === -1 ? '' : text.slice(0, sep).trim();
    const body = sep === -1 ? '' : text.slice(sep + 2).trim();
    if (!title || !body) return reply(Embed.warning(`Use \`;;\` between the title and the message:\n\`${PREFIX}servernotice send ${guildId} Your feed is back ;; We fixed the problem that paused it.\``));
    if (title.length > 200 || body.length > 3500) return reply(Embed.warning('Keep the title under 200 characters and the message under 3500.'));

    const r = await sendServerNotice(client, { guildId, type, title, body, by: message.author.id });
    if (!r.created) return reply(Embed.warning('Not sent. That server is blacklisted.'));
    return reply(Embed.success(
      `Notice is on that server's dashboard.\nOwner DM: ${r.dm ? 'delivered' : '**not delivered** (closed DMs, or the owner isn\'t known)'}\nWebhook: ${r.webhook ? 'delivered' : 'none or failed'}`,
    ));
  },
};
