// ============================================================
//  commands/utility/recap.js
//  Category : Utility  |  Requires Manage Server
//
//  b!recap                      the current settings
//  b!recap on | off
//  b!recap channel #channel     where it's posted (a channel members read)
//  b!recap day monday           which day, and
//  b!recap hour 17              which hour, in UTC
//  b!recap names on | off       name the most active members and level-ups
//  b!recap preview              this week so far, posted here
//
//  Same settings as the dashboard's Digest page (handlers/recapSystem.js).
// ============================================================

import { Embed } from '../../config/embeds.js';
import { Permissions } from '../../config/guildPermissions.js';
import { getRecapConfig, setRecapConfig, buildRecap, recapEmbed, dayName, RecapError } from '../../handlers/recapSystem.js';

const onOff = v => (/^(on|yes|true|enable)$/i.test(v) ? true : /^(off|no|false|disable)$/i.test(v) ? false : null);

function status(cfg, prefix) {
  return [
    `**Weekly recap:** ${cfg.enabled ? 'on' : 'off'}`,
    `**Channel:** ${cfg.channel_id ? `<#${cfg.channel_id}>` : 'not set'}`,
    `**When:** ${dayName(cfg.weekday)}s at ${String(cfg.hour_utc).padStart(2, '0')}:00 UTC`,
    `**Names members:** ${cfg.names ? 'yes (never anyone hidden from the XP leaderboard)' : 'no, counts only'}`,
    '',
    `It sums up the week: new members, messages and the most active members (these need \`${prefix}analytics on\`), level-ups, giveaways and tickets. A week with nothing to report is skipped.`,
    `\`${prefix}recap preview\` shows this week so far.`,
  ].join('\n');
}

export default {
  name: 'recap',
  aliases: ['weeklyrecap'],
  description: 'Post a weekly summary of the server for members: new members, the most active people, level-ups, giveaways and tickets.',
  example: '{prefix}recap channel #general\n{prefix}recap on\n{prefix}recap day friday\n{prefix}recap hour 18\n{prefix}recap names off\n{prefix}recap preview',
  usage: '{prefix}recap [on | off | channel #channel | day <weekday> | hour <0-23> | names on|off | preview]',
  requiredPermission: Permissions.MANAGE_GUILD,
  cooldown: 3,

  async execute({ client, message, args, prefix }) {
    const guildId = message.guildId;
    const sub = (args[0] ?? '').toLowerCase();
    const reply = (kind, text, title) => message.reply({ embeds: [Embed[kind](text, title).toJSON()], allowedMentions: { parse: [] } });

    try {
      if (!sub) return reply('info', status(getRecapConfig(guildId), prefix), 'Weekly recap');
      if (sub === 'preview') {
        const cfg = getRecapConfig(guildId);
        const guild = await client.rest.get(`/guilds/${guildId}`).catch(() => null);
        const embed = recapEmbed(buildRecap(guildId), { names: !!cfg.names, serverName: guild?.name ?? null });
        return message.reply({ content: 'This week so far, as the recap would show it:', embeds: [embed], allowedMentions: { parse: [] } });
      }
      if (sub === 'on' || sub === 'off') {
        const cfg = setRecapConfig(guildId, { enabled: sub === 'on' });
        return reply('success', cfg.enabled ? `The recap is on. It posts in <#${cfg.channel_id}> on ${dayName(cfg.weekday)}s at ${String(cfg.hour_utc).padStart(2, '0')}:00 UTC.` : 'The recap is off.');
      }
      if (sub === 'channel') {
        const id = (args[1] ?? '').replace(/[<#>]/g, '');
        if (!/^\d{5,25}$/.test(id)) return reply('warning', `Mention a channel, like \`${prefix}recap channel #general\`.`);
        setRecapConfig(guildId, { channel_id: id });
        return reply('success', `The recap will post in <#${id}>.${getRecapConfig(guildId).enabled ? '' : ` Turn it on with \`${prefix}recap on\`.`}`);
      }
      if (sub === 'day') {
        const cfg = setRecapConfig(guildId, { weekday: args[1] ?? '' });
        return reply('success', `The recap posts on ${dayName(cfg.weekday)}s.`);
      }
      if (sub === 'hour') {
        const cfg = setRecapConfig(guildId, { hour_utc: Number(args[1]) });
        return reply('success', `The recap posts at ${String(cfg.hour_utc).padStart(2, '0')}:00 UTC.`);
      }
      if (sub === 'names') {
        const v = onOff(args[1] ?? '');
        if (v === null) return reply('warning', `Use \`${prefix}recap names on\` or \`${prefix}recap names off\`.`);
        setRecapConfig(guildId, { names: v });
        return reply('success', v ? 'The recap names the most active members and who levelled up. Members hidden from the XP leaderboard are never named.' : 'The recap shows counts only and names nobody.');
      }
      return reply('warning', `Unknown option. \`${prefix}recap\` shows the settings and what you can change.`);
    } catch (err) {
      if (err instanceof RecapError) return reply('warning', err.message);
      throw err;
    }
  },
};
