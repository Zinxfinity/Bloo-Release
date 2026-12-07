// ============================================================
//  commands/utility/health.js
//  Category : Utility  |  Requires Manage Server
//
//  b!health          what's broken in Bloo's setup here, and how to fix it
//  b!health all      also list features this server hasn't set up yet
//
//  Same check as the dashboard's Server Health page (handlers/guildHealth.js).
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import db from '../../db.js';
import { fetchHealthMeta, runHealth } from '../../handlers/guildHealth.js';
import { setupProgress } from '../../handlers/setupMilestones.js';

const ICON = { error: '🔴', warn: '🟡', info: '⚪' };

export default {
  name: 'health',
  aliases: ['checkup', 'setupcheck'],
  description: 'Check Bloo\'s setup in this server: deleted channels or roles, roles Bloo can\'t give out, missing permissions and paused feeds.',
  example: '{prefix}health\n{prefix}health all',
  usage: '{prefix}health [all]',
  requiredPermission: Permissions.MANAGE_GUILD,
  cooldown: 15,

  async execute({ client, message, args, prefix }) {
    const guildId = message.guildId;
    let meta;
    try {
      meta = await fetchHealthMeta(path => client.rest.get(path), guildId, { fresh: true });
    } catch {
      return message.reply({ embeds: [Embed.warning('Fluxer didn\'t answer, so the check can\'t run right now. Try again in a minute.').toJSON()] });
    }
    const { issues, counts } = runHealth(db, guildId, meta, { prefix });
    // Setup progress (handlers/setupMilestones.js); finishing it earns the
    // owner the Server Architect badge.
    const setup = setupProgress(guildId, { broken: counts.error, prefix });
    const bar = n => '▰'.repeat(n) + '▱'.repeat(setup.total - n);
    const next = setup.steps.find(s => !s.done);
    const setupLine = setup.complete
      ? `\n\n**Setup:** ${bar(setup.total)} all ${setup.total} steps done.${setup.justCompleted ? ' 🏛️ The server owner just earned the **Server Architect** badge on their rank card.' : ''}`
      : `\n\n**Setup:** ${bar(setup.done)} ${setup.done} of ${setup.total}. Next: ${next.label} (\`${next.command}\`). Finish every step and the owner earns the 🏛️ Server Architect badge.`;
    const showAll = (args[0] ?? '').toLowerCase() === 'all';
    const shown = issues.filter(i => showAll || i.severity !== 'info');
    const problems = counts.error + counts.warn;

    if (!shown.length) {
      const tail = counts.info && !showAll ? `\n\n${counts.info} ${counts.info === 1 ? 'feature isn\'t' : 'features aren\'t'} set up yet. \`${prefix}health all\` lists them.` : '';
      return message.reply({ embeds: [Embed.success(`Nothing is broken. Every channel, role and permission Bloo uses here checks out.${tail}${setupLine}`, 'Server health').toJSON()] });
    }

    const lines = shown.slice(0, 15).map(i => `${ICON[i.severity]} **${i.title}**\n${i.detail}${i.command ? `\nFix: \`${i.command}\`` : ''}`);
    if (shown.length > 15) lines.push(`and ${shown.length - 15} more on the dashboard's Server Health page.`);
    const head = problems ? `${problems} ${problems === 1 ? 'thing needs' : 'things need'} fixing.` : 'Nothing is broken.';
    const tail = !showAll && counts.info ? `\n\n${counts.info} more ${counts.info === 1 ? 'suggestion' : 'suggestions'}: \`${prefix}health all\`` : '';
    const text = `${head}\n\n${lines.join('\n\n')}${tail}`.slice(0, 3600) + setupLine;
    const embed = problems ? Embed.warning(text, 'Server health') : Embed.info(text, 'Server health');
    return message.reply({ embeds: [embed.toJSON()], allowedMentions: { parse: [] } });
  },
};
