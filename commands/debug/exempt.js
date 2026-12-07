// ============================================================
//  commands/debug/exempt.js
//  Category : Debug  |  Access: Bot Owner
//
//  Give testers access to held features, or let them skip waits.
//  Words in any order.
//
//  !exempt                                         , who is exempt from what
//  !exempt add <@user> <feature…> [30m|2h|1d]      , e.g. add @sam economy 1d
//  !exempt remove <@user> <feature…|all>           , back to normal
//
//  Access: economy, backgrounds, beta, or a beta command's name.
//  Waits:  timers, daily, expedition, commands.
//  Without a time it stays until removed. With no user it applies to you.
//  Removal steps for the whole feature: top of handlers/devExempt.js.
// ============================================================

import { Embed } from '../../config/embeds.js';
import { ACCESS_FEATURES, WAIT_FEATURES, EXEMPT_FEATURES, addExemptions, removeExemptions, listExemptions } from '../../handlers/devExempt.js';
import { betaCommands } from '../../handlers/betaTesters.js';

const UNIT = { m: 60, h: 3600, d: 86_400 };
const MAX_S = 30 * 86_400;
const ADD = new Set(['add', 'on', 'give', 'grant']);
const REMOVE = new Set(['remove', 'off', 'take', 'revoke']);

const label = f => f.startsWith('cmd:') ? `the \`${f.slice(4)}\` beta command` : `\`${f}\``;

export default {
  name: 'exempt',
  aliases: ['devexempt', 'testaccess'],
  description: 'Testing: let someone use a held feature (economy, card backgrounds, beta commands) or skip waits.',
  usage: '{prefix}exempt [add | remove] <@user> <economy | backgrounds | beta | <beta command> | timers | daily | expedition | commands | all> [30m | 2h | 1d]',
  requiredPermission: 'BOT_OWNER',
  cooldown: 0,

  async execute({ message, args, client, prefix }) {
    const P = prefix ?? 'b!';
    const reply = e => message.reply({ embeds: [e.toJSON()], allowedMentions: { parse: [] } });
    const words = args.map(a => a.toLowerCase());
    const mode = words.find(w => ADD.has(w)) ? 'add' : words.find(w => REMOVE.has(w)) ? 'remove' : null;
    const betaNames = new Set((client ? betaCommands(client) : []).map(c => c.name));
    const group = obj => Object.entries(obj).map(([k, v]) => `\`${k}\` ${v}`).join('\n');
    const featureHelp = `**Access to held features**\n${group(ACCESS_FEATURES)}${betaNames.size ? `\nBeta commands: ${[...betaNames].map(n => `\`${n}\``).join(', ')}` : ''}\n\n**Skip waits**\n${group(WAIT_FEATURES)}`;

    if (!mode) {
      const rows = listExemptions();
      const lines = rows.map(r => `<@${r.user_id}> ${label(r.feature)}${r.expires_at ? `, ends <t:${r.expires_at}:R>` : ''}`);
      return reply(Embed.info(
        `${lines.join('\n') || 'Nobody is exempt from anything.'}\n\n${featureHelp}\n\n-# ${P}exempt add <@user> <feature…> [30m | 2h | 1d]\n-# ${P}exempt remove <@user> <feature… | all>`,
        'Dev Exemptions'
      ));
    }

    const userId = args.map(a => a.match(/\d{15,22}/)?.[0]).find(Boolean) ?? message.author.id;
    const all = words.includes('all');
    const picked = all ? Object.keys(EXEMPT_FEATURES) : [...new Set([
      ...words.filter(w => EXEMPT_FEATURES[w]),
      ...words.filter(w => betaNames.has(w)).map(w => `cmd:${w}`),
    ])];
    const timeArg = words.map(w => w.match(/^(\d+)([mhd])$/)).find(Boolean);
    const seconds = timeArg ? Math.min(Number(timeArg[1]) * UNIT[timeArg[2]], MAX_S) : null;

    if (!picked.length) {
      return reply(Embed.danger(`Name at least one feature, or \`all\`.\n\n${featureHelp}`, 'Dev Exemptions'));
    }

    if (mode === 'remove') {
      const n = removeExemptions(userId, all ? ['all'] : picked);
      return reply(Embed.success(
        n ? `<@${userId}> is back to normal for: ${all ? 'everything' : picked.map(label).join(', ')}.` : `<@${userId}> wasn't exempt from that.`,
        'Dev Exemptions'
      ));
    }

    const until = addExemptions(userId, picked, message.author.id, seconds);
    return reply(Embed.success(
      `<@${userId}> now has:\n${picked.map(f => EXEMPT_FEATURES[f] ? `\`${f}\` ${EXEMPT_FEATURES[f]}` : label(f)).join('\n')}\n\n${until ? `Ends <t:${until}:R>.` : `Stays until \`${P}exempt remove\`.`}`,
      'Dev Exemptions'
    ));
  },
};
