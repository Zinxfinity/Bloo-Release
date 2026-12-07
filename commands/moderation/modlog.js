// ============================================================
//  commands/moderation/modlog.js
//  Category : Moderation  |  Access 0  |  Requires Ban Members (default)
//
//  Configure the message logger, log channel, event toggles,
//  and per-channel ignore rules (staff chat, bot spam, etc.)
//
//  Subcommands:
//    channel <#ch|off>          , set or clear the message log channel
//    cases   <#ch|off>          , set or clear the moderation case channel
//    actions                    , list every case type and how it is posted
//    action <type|all> <setting> [value]
//                               , per case type: post or not, own channel,
//                                 colour, own title/text/footer, style, and
//                                 who is pinged (nobody unless set)
//    placeholders               , what a case layout can use
//    enable  <type>             , enable a log type
//    disable <type>             , disable a log type
//    ignore  <#ch>              , add a channel to the ignore list
//    unignore <#ch>             , remove a channel from the ignore list
//    ignored                    , list all ignored channels
//    status                     , show full configuration (default)
//
//  Log types:  sent | edited | deleted | bot
//
//  Gate 1 : accessLevel 0
//  Gate 2 : requiredPermission BAN_MEMBERS, configurable
// ============================================================

import { Embed }                              from '../../config/embeds.js';
import {
  getMsgLogConfig,
  setMsgLogChannel,
  setMsgLogToggle,
  addIgnoredChannel,
  removeIgnoredChannel,
  getIgnoredChannels,
  setMsgLogStyle,
} from '../../handlers/messageLogger.js';
import {
  getModlogConfig, setModlogStyle,
  CASE_ACTIONS, CASE_PLACEHOLDERS, CASE_STYLES, caseActionLabel, getActionRules, setActionRule, resetActionRule,
  parseHexColor, previewCasePayload, canPingEveryone, ModlogRuleError,
} from '../../handlers/modLog.js';
import { getModlogChannel, setModlogChannel } from '../../handlers/guildSettings.js';
import { Permissions } from '../../config/guildPermissions.js';
import { isChannelInGuild, getGuildChannel } from '../../utils/channelGuard.js';
import { LOG_KINDS, LOG_GROUPS, KIND, kindsIn, resolveKind } from '../../handlers/logging/kinds.js';
import { setKind, allKinds, groupChannels, setGroupChannel } from '../../handlers/logging/settings.js';

// Channels a log can go to: text, announcement, and forum or media (a post
// per group inside).
const LOG_CHANNEL_TYPES = new Set([0, 5, 15, 16]);

const hex = n => `#${Number(n).toString(16).padStart(6, '0')}`;
// How a saved ping reads in a reply. Replies never notify (allowedMentions is empty).
const pingText = p => (p === 'everyone' || p === 'here' ? `@${p}` : `<@&${p}>`);

// ─── Helpers ─────────────────────────────────────────────────

// Log kinds and groups live in handlers/logging/kinds.js (one list for this
// command, the dashboard and the code that posts). `enable` and `disable`
// take a kind (`deleted`), a group (`members`) or `all`; `bot` is the switch
// for including bots' messages and voice activity.
const LOG_TYPES = LOG_KINDS.map(k => k.key);
const GROUP_WORDS = { ...Object.fromEntries(Object.keys(LOG_GROUPS).map(g => [g, g])), message: 'messages', member: 'members', channels_and_roles: 'structure', invites_and_threads: 'community' };
// The kinds a word stands for: one kind, a group, or all of them.
function kindsFor(word) {
  const w = String(word ?? '').toLowerCase();
  if (w === 'all') return LOG_TYPES;
  if (GROUP_WORDS[w]) return kindsIn(GROUP_WORDS[w]).map(k => k.key);
  const k = resolveKind(w);
  return k ? [k] : null;
}
const typesHelp = () => Object.entries(LOG_GROUPS).map(([g, info]) => `**${info.label}** (\`${g}\`): ${kindsIn(g).map(k => `\`${k.key}\``).join(' ')}`).join('\n');

function parseChannelId(arg) {
  if (!arg) return null;
  const m = arg.match(/^<#(\d+)>$/) ?? arg.match(/^\d{17,20}$/);
  return m?.[1] ?? (m?.[0] ?? null);
}

function tog(val) {
  return val ? '🟢 **On**' : '⚫ **Off**';
}

const STYLE_NAMES = { detailed: 'Detailed', minimal: 'Minimal', embed: 'Embed' };

function buildStatusEmbed(guildId, msgCfg, modCfg, ignoredIds, prefix, caseChannelId, customTypes = 0) {
  msgCfg = msgCfg ?? {};
  modCfg = modCfg ?? {};
  const on = allKinds(guildId);
  const own = groupChannels(guildId);

  const channel = msgCfg.channel_id ? `<#${msgCfg.channel_id}>${msgCfg.enabled ? '' : ' (off)'}` : '⚫ Not set';
  const caseChannel = caseChannelId ? `<#${caseChannelId}>` : `⚫ Not set (\`${prefix}modlog cases #channel\`)`;

  const ignoredList = ignoredIds.length
    ? ignoredIds.map(id => `<#${id}>`).join('\n')
    : '*None, all channels are logged*';

  const groups = Object.entries(LOG_GROUPS).map(([g, info]) => ({
    name: `${info.label}${own[g] ? ` → <#${own[g]}>` : ''}`,
    value: kindsIn(g).map(k => `${on[k.key] ? '🟢' : '⚫'} \`${k.key}\``).join('  ').slice(0, 1024),
    inline: false,
  }));

  return Embed.info('📋  Modlog: Configuration')
    .addFields(
      { name: '📣  Log Channel', value: channel, inline: true },
      { name: '⚖️  Case Log Channel', value: caseChannel, inline: true },
      { name: '🎨  Log Style', value: STYLE_NAMES[msgCfg.log_style] ?? 'Detailed', inline: true },
      ...groups,
      { name: '🤖  Bots', value: tog(msgCfg.log_bot), inline: true },
      { name: '🎨  Case Log Style', value: modCfg.log_style === 'minimal' ? 'Minimal' : 'Detailed', inline: true },
      { name: '🔧  Case Types', value: customTypes ? `${customTypes} customised (\`${prefix}modlog actions\`)` : `All default (\`${prefix}modlog actions\`)`, inline: true },
      { name: `🚫  Ignored Channels (${ignoredIds.length})`, value: ignoredList, inline: false },
    )
    .setFooter({ text: `${prefix}modlog enable|disable <type|group|all>  ·  ${prefix}modlog logchannel <group> <#ch>  ·  a forum gets a post per group` });
}

// ─── Command ──────────────────────────────────────────────────

export default {
  name: 'modlog',
  aliases: ['msglog', 'messagelog', 'mlog'],
  description: 'Choose where moderation cases and message logs go, what gets logged, and which channels to leave out.',
  usage: '{prefix}modlog <channel | cases | enable | disable | logchannel | style | status | ignore | unignore | ignored>\n{prefix}modlog actions\n{prefix}modlog action <type | all> <on | off | channel | color | title | text | footer | fields | style | ping | preview | reset> [value]\n{prefix}modlog placeholders',
  example:
    '{prefix}modlog channel #mod-logs\n' +
    '{prefix}modlog enable members\n' +
    '{prefix}modlog logchannel all #logs-forum\n' +
    '{prefix}modlog style logs embed\n' +
    '{prefix}modlog cases #mod-cases\n' +
    '{prefix}modlog action ban channel #ban-log\n' +
    '{prefix}modlog action warn ping @Moderators\n' +
    '{prefix}modlog action ban text {target_mention} was banned. Reason: {reason}\n' +
    '{prefix}modlog action ban preview\n' +
    '{prefix}modlog action note off\n' +
    '{prefix}modlog ignore #staff-chat\n' +
    '{prefix}modlog enable deleted\n' +
    '{prefix}modlog status',
  category: 'moderation',

  requiredPermission: Permissions.BAN_MEMBERS,

  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const PREFIX  = prefix ?? process.env.PREFIX ?? 'b!';
    const guildId = message.guildId;

    if (!guildId) {
      await message.reply({ embeds: [Embed.danger('Server Only').setDescription('This command can only be used inside a server.').toJSON()] });
      return;
    }

    const [sub, ...rest] = args;

    // ── No args / status ──────────────────────────────────
    if (!sub || sub.toLowerCase() === 'status') {
      const msgCfg     = getMsgLogConfig(guildId) ?? {};
      const modCfg     = getModlogConfig(guildId) ?? {};
      const ignoredIds = getIgnoredChannels(guildId);
      await message.reply({ embeds: [buildStatusEmbed(guildId, msgCfg, modCfg, ignoredIds, PREFIX, getModlogChannel(guildId), getActionRules(guildId).filter(r => r.custom).length).toJSON()] });
      return;
    }

    switch (sub.toLowerCase()) {

      // ── actions ───────────────────────────────────────────
      // Every case type and how its posts are set up.
      case 'actions':
      case 'types': {
        const fallback = getModlogChannel(guildId);
        const lines = getActionRules(guildId).map(r => {
          const bits = [];
          if (!r.enabled) bits.push('⚫ not posted');
          else bits.push(r.channelId ? `<#${r.channelId}>` : (fallback ? 'case channel' : 'no channel'));
          if (r.color !== null) bits.push(hex(r.color));
          if (r.ping) bits.push(`pings ${pingText(r.ping)}`);
          if (r.title || r.body || r.footer || !r.showFields) bits.push('own layout');
          if (r.style !== 'default') bits.push(r.style);
          return `${r.custom ? '🔧' : '▫️'} \`${r.action}\` · ${bits.join(' · ')}`;
        });
        await message.reply({
          embeds: [Embed.info(lines.join('\n'), '⚖️  Case types')
            .setFooter({ text: `${PREFIX}modlog action <type> ...  ·  ${PREFIX}modlog action (for every option)  ·  🔧 = customised` }).toJSON()],
          allowedMentions: { parse: [] },
        });
        return;
      }

      // ── placeholders ──────────────────────────────────────
      case 'placeholders': {
        await message.reply({ embeds: [Embed.info(
          CASE_PLACEHOLDERS.map(([p, what]) => `\`${p}\` · ${what}`).join('\n') +
          `\n\nUse them in a case type's title, text and footer, for example:\n\`${PREFIX}modlog action ban text {target_mention} was banned by {moderator}.\\nReason: {reason}\`\n\`\\n\` starts a new line. Mentions in a layout are shown but never notify anyone.`,
          'Placeholders for case layouts').toJSON()] });
        return;
      }

      // ── action <type|all> <setting> [value] ───────────────
      // Shapes the case log per type of case. The case is always recorded
      // (b!history, the dashboard); this only changes the post. Same
      // settings as the dashboard's Mod Logs page.
      case 'action':
      case 'type': {
        const type = rest[0]?.toLowerCase();
        const what = rest[1]?.toLowerCase() === 'colour' ? 'color' : rest[1]?.toLowerCase() === 'body' ? 'text' : rest[1]?.toLowerCase();
        const value = rest[2];
        const usage =
          `**Where and whether**\n` +
          `\`${PREFIX}modlog action <type> off\` · stop posting that type (still recorded), \`on\` to undo\n` +
          `\`${PREFIX}modlog action <type> channel #channel\` · or \`default\`\n\n` +
          `**How it looks**\n` +
          `\`${PREFIX}modlog action <type> color #ff8800\` · or \`default\`\n` +
          `\`${PREFIX}modlog action <type> title <text>\` · your own title\n` +
          `\`${PREFIX}modlog action <type> text <text>\` · your own wording (\`\\n\` for a new line)\n` +
          `\`${PREFIX}modlog action <type> footer <text>\`\n` +
          `\`${PREFIX}modlog action <type> fields off\` · hide the standard Target, Executor and Reason\n` +
          `\`${PREFIX}modlog action <type> style <detailed|minimal|default>\`\n` +
          `\`${PREFIX}modlog action <type> preview\` · see it without posting a case\n` +
          `Use \`default\` as the text to clear a title, text or footer. \`${PREFIX}modlog placeholders\` lists what you can put in them.\n\n` +
          `**Who is pinged**\n` +
          `\`${PREFIX}modlog action <type> ping @role\` · or \`everyone\`, \`here\`, \`off\`\n` +
          `Nobody is pinged unless you set this. Mentions written in a layout or a reason never notify anyone.\n\n` +
          `\`${PREFIX}modlog action <type> reset\` · back to normal\n\n` +
          `**Types:** ${CASE_ACTIONS.map(x => `\`${x}\``).join(', ')}, or \`all\`. \`other\` covers everything else Bloo records as a case, like role rules and XP changes.\n` +
          `See what's set with \`${PREFIX}modlog actions\`.`;
        const SETTINGS = ['on', 'off', 'channel', 'color', 'ping', 'reset', 'title', 'text', 'footer', 'fields', 'style', 'preview'];
        const types = type === 'all' ? CASE_ACTIONS : CASE_ACTIONS.includes(type) ? [type] : null;
        if (!types || !SETTINGS.includes(what)) {
          await message.reply({ embeds: [Embed.info(usage, 'Case types').toJSON()] });
          return;
        }
        const named = type === 'all' ? 'Every case type' : `**${caseActionLabel(type)}** cases`;
        const done = text => message.reply({ embeds: [Embed.success(text).toJSON()], allowedMentions: { parse: [] } });
        const bad = text => message.reply({ embeds: [Embed.warning(text).toJSON()] });
        const isDefault = v => ['default', 'off', 'none', 'reset'].includes(String(v ?? '').toLowerCase());
        const each = patch => { for (const t of types) setActionRule(guildId, t, patch); };
        try {
          if (what === 'preview') {
            if (type === 'all') return void await bad(`Preview one type at a time, like \`${PREFIX}modlog action ban preview\`.`);
            const p = previewCasePayload(guildId, type, { serverName: message.guild?.name ?? 'Your server' });
            const r = getActionRules(guildId).find(x => x.action === type);
            const note = `-# Preview of a **${caseActionLabel(type)}** case with made-up people. ${r.ping ? `A real one pings ${pingText(r.ping)}.` : 'A real one pings nobody.'}${r.enabled ? '' : ' This type is switched off, so it isn\'t posted.'}`;
            return void await message.reply({ content: [note, p.content].filter(Boolean).join('\n').slice(0, 2000), embeds: p.embeds ?? [], allowedMentions: { parse: [] }, allowed_mentions: { parse: [] } });
          }
          if (what === 'reset') {
            if (type === 'all') resetActionRule(guildId, 'all'); else resetActionRule(guildId, type);
            return void await done(`${named} are back to normal: posted in the case channel with the standard look, and nobody is pinged.`);
          }
          if (what === 'on' || what === 'off') {
            each({ enabled: what === 'on' });
            return void await done(what === 'on'
              ? `${named} are posted again.`
              : `${named} are no longer posted. They're still recorded, so \`${PREFIX}history\` and the dashboard show them.`);
          }
          if (what === 'channel') {
            if (isDefault(value)) { each({ channelId: null }); return void await done(`${named} go to the case channel again.`); }
            const channelId = parseChannelId(value);
            const ch = channelId ? await getGuildChannel(client, guildId, channelId) : null;
            if (!ch) return void await bad('Mention a channel in this server, or use `default`.');
            if (![0, 5].includes(ch.type)) return void await bad('Cases need a text or announcement channel.');
            each({ channelId });
            return void await done(`${named} are now posted in <#${channelId}>.`);
          }
          if (what === 'color') {
            if (isDefault(value)) { each({ color: null }); return void await done(`${named} use the standard colour again.`); }
            const color = parseHexColor(value);
            if (color === null) return void await bad('Give a hex colour like `#ff8800`, or `default`.');
            each({ color });
            return void await message.reply({ embeds: [Embed.success(`${named} now use ${hex(color)}.`).setColor(color).toJSON()] });
          }
          if (what === 'title' || what === 'text' || what === 'footer') {
            // The words as typed, so line breaks survive; "\n" also starts a new line.
            const raw = String(message.content ?? '').match(new RegExp(`\\b(?:action|type)\\s+\\S+\\s+${rest[1]}\\s+([\\s\\S]+)$`, 'i'))?.[1] ?? rest.slice(2).join(' ');
            const text = raw.replace(/\\n/g, '\n').trim();
            const key = what === 'text' ? 'body' : what;
            if (!text) return void await bad(`Add the ${what} after the command, or \`default\` to clear it. \`${PREFIX}modlog placeholders\` lists what you can use.`);
            if (isDefault(text)) { each({ [key]: null }); return void await done(`${named} use the standard ${what} again.`); }
            each({ [key]: text });
            return void await done(`${named} now use your ${what}.${type === 'all' ? '' : ` See it with \`${PREFIX}modlog action ${type} preview\`.`}`);
          }
          if (what === 'fields') {
            const v = value?.toLowerCase();
            if (!['on', 'off'].includes(v)) return void await bad(`Usage: \`${PREFIX}modlog action ${type} fields <on|off>\``);
            each({ showFields: v === 'on' });
            return void await done(v === 'on' ? `${named} show the standard Target, Executor and Reason again.` : `${named} now show only your own text.`);
          }
          if (what === 'style') {
            const v = value?.toLowerCase();
            if (!CASE_STYLES.includes(v)) return void await bad(`Usage: \`${PREFIX}modlog action ${type} style <detailed|minimal|default>\`. \`default\` follows the server's case log style.`);
            each({ style: v });
            return void await done(v === 'default' ? `${named} follow the server's case log style again.` : `${named} now use the **${v}** style.`);
          }
          // ping: nobody unless set here.
          if (isDefault(value)) { each({ ping: null }); return void await done(`${named} no longer ping anyone.`); }
          const word = String(value ?? '').toLowerCase().replace(/^@/, '');
          if (word === 'everyone' || word === 'here' || value === guildId) {
            if (!await canPingEveryone(client, guildId, message.author.id)) {
              return void await bad('Setting an @everyone or @here ping needs the **Mention Everyone** permission, since Bloo would be pinging on your behalf.');
            }
            const p = word === 'here' ? 'here' : 'everyone';
            each({ ping: p });
            return void await done(`${named} now ping @${p} when they're posted. Bloo needs the Mention Everyone permission in that channel for it to notify people.`);
          }
          const roleId = value?.match(/^<@&(\d+)>$/)?.[1] ?? (/^\d{15,22}$/.test(value ?? '') ? value : null);
          const roles = roleId ? await client.rest.get(`/guilds/${guildId}/roles`).catch(() => null) : null;
          if (!roleId || (Array.isArray(roles) && !roles.some(r => r.id === roleId))) {
            return void await bad('Mention a role in this server, or use `everyone`, `here` or `off`.');
          }
          each({ ping: roleId });
          return void await done(`${named} now ping <@&${roleId}> when they're posted.`);
        } catch (err) {
          if (err instanceof ModlogRuleError) return void await bad(err.message);
          throw err;
        }
      }

      // ── style <messages|cases> <detailed|minimal> ─────────
      // Detailed (default) gives each entry several lines (a card, for
      // cases); minimal fits each entry on one line. Both always name the
      // person as username#0000 (id).
      case 'style': {
        const which  = rest[0]?.toLowerCase();
        const style  = rest[1]?.toLowerCase();
        const target = ['messages', 'message', 'msg', 'logs', 'log'].includes(which) ? 'messages'
                     : ['cases', 'case', 'mod'].includes(which) ? 'cases' : null;
        const allowed = target === 'cases' ? ['detailed', 'minimal'] : ['detailed', 'minimal', 'embed'];
        if (!target || !allowed.includes(style)) {
          await message.reply({ embeds: [Embed.warning(
            `Usage: \`${PREFIX}modlog style logs <detailed|minimal|embed>\` or \`${PREFIX}modlog style cases <detailed|minimal>\`\n\n` +
            '**Detailed** (default) gives each log entry several lines of plain text. **Minimal** fits each one on a single line. **Embed** shows each one as a card with fields and a colour for what happened. The style covers every log; cases have their own.'
          ).toJSON()] });
          return;
        }
        if (target === 'messages') setMsgLogStyle(guildId, style);
        else setModlogStyle(guildId, style);
        await message.reply({ embeds: [Embed.success(`The ${target === 'messages' ? 'logs now use' : 'case log now uses'} the **${style}** style.`).toJSON()] });
        return;
      }

      // ── logchannel <group|all> <#ch | off> ───────────────────
      // A group's own channel instead of the main log channel. A forum or
      // media channel gets one post per group, with the logs inside
      // (gatomutualista's request, 2026-11-24).
      case 'logchannel':
      case 'groupchannel': {
        const word = rest[0]?.toLowerCase();
        const groups = word === 'all' ? Object.keys(LOG_GROUPS) : GROUP_WORDS[word] ? [GROUP_WORDS[word]] : null;
        if (!groups || !rest[1]) {
          await message.reply({ embeds: [Embed.warning(
            `Usage: \`${PREFIX}modlog logchannel <group|all> <#channel|off>\`\n\n` +
            `Groups: ${Object.entries(LOG_GROUPS).map(([g, i]) => `\`${g}\` (${i.label})`).join(', ')}\n\n` +
            '`off` sends that group back to the main log channel. Pick a forum and Bloo keeps one post per group in it.'
          ).toJSON()] });
          return;
        }
        if (['off', 'none', 'reset'].includes(rest[1].toLowerCase())) {
          for (const g of groups) setGroupChannel(guildId, g, null);
          await message.reply({ embeds: [Embed.success(`${groups.length > 1 ? 'Every group goes' : `**${LOG_GROUPS[groups[0]].label}** goes`} to the main log channel again.`).toJSON()] });
          return;
        }
        const channelId = parseChannelId(rest[1]);
        const ch = channelId ? await getGuildChannel(client, guildId, channelId) : null;
        if (!ch) {
          await message.reply({ embeds: [Embed.danger('Channel Not Found').setDescription(`Could not find that channel in this server. Make sure I can see it.`).toJSON()] });
          return;
        }
        if (!LOG_CHANNEL_TYPES.has(Number(ch.type))) {
          await message.reply({ embeds: [Embed.warning('Not a Log Channel').setDescription('Logs can go to a text, announcement, forum or media channel.').toJSON()] });
          return;
        }
        for (const g of groups) setGroupChannel(guildId, g, channelId);
        const forum = [15, 16].includes(Number(ch.type));
        await message.reply({ embeds: [Embed.success('Log Channel Set').setDescription(
          `${groups.map(g => `**${LOG_GROUPS[g].label}**`).join(', ')} ${groups.length > 1 ? 'go' : 'goes'} to <#${channelId}>${forum ? ', each in its own post' : ''}.` +
          `\n-# Turn kinds on with \`${PREFIX}modlog enable <type|group>\`.`
        ).toJSON()] });
        return;
      }

      // ── cases <#ch | off> ─────────────────────────────────
      // Where moderation case embeds (bans, kicks, warns...) are posted. Only
      // the dashboard could set this before, so bot-only servers never got
      // case posts even though this command's description promised them.
      case 'cases': {
        const arg = rest[0]?.toLowerCase();
        if (arg === 'off' || arg === 'none' || arg === 'disable') {
          setModlogChannel(guildId, null);
          await message.reply({ embeds: [Embed.warning('Case Log Disabled').setDescription('Moderation cases are still recorded, just not posted to a channel.').toJSON()] });
          return;
        }
        const channelId = parseChannelId(rest[0]);
        if (!channelId || !await isChannelInGuild(client, guildId, channelId)) {
          await message.reply({ embeds: [Embed.warning('Invalid Channel').setDescription(`Usage: \`${PREFIX}modlog cases <#channel|off>\` (a channel in this server)`).toJSON()] });
          return;
        }
        setModlogChannel(guildId, channelId);
        await message.reply({ embeds: [Embed.success('Case Log Set').setDescription(`Moderation cases will be posted in <#${channelId}>.`).toJSON()] });
        return;
      }

      // ── channel <#ch | off> ───────────────────────────────
      case 'channel': {
        const arg = rest[0]?.toLowerCase();

        if (!arg) {
          await message.reply({
            embeds: [
              Embed.warning('Missing Argument')
                .setDescription(
                  `Provide a channel or \`off\` to disable.\n\n` +
                  `**Set:**   \`${PREFIX}modlog channel <#channel>\`\n` +
                  `**Clear:** \`${PREFIX}modlog channel off\``
                )
                .toJSON(),
            ],
          });
          return;
        }

        if (arg === 'off' || arg === 'none' || arg === 'disable') {
          setMsgLogChannel(guildId, null);
          await message.reply({
            embeds: [
              Embed.warning('Logging Disabled')
                .setDescription(
                  'Message logging has been **disabled**. No events will be recorded.\n\n' +
                  `-# Your toggle settings are preserved. Re-enable with \`${PREFIX}modlog channel <#channel>\`.`
                )
                .toJSON(),
            ],
          });
          return;
        }

        const channelId = parseChannelId(rest[0]);
        if (!channelId) {
          await message.reply({
            embeds: [
              Embed.warning('Invalid Channel')
                .setDescription(`Mention a channel or provide its ID.\n\nUsage: \`${PREFIX}modlog channel <#channel>\``)
                .toJSON(),
            ],
          });
          return;
        }

        // Must be a channel of this server: the logger copies every message
        // into it, so pointing it at another server would leak this one's chat.
        const logCh = await getGuildChannel(client, guildId, channelId);
        if (!logCh) {
          await message.reply({
            embeds: [Embed.danger('Channel Not Found').setDescription(`Could not find <#${channelId}> in this server. Make sure I have access to it.`).toJSON()],
          });
          return;
        }
        if (!LOG_CHANNEL_TYPES.has(Number(logCh.type))) {
          await message.reply({ embeds: [Embed.warning('Not a Log Channel').setDescription('Logs can go to a text, announcement, forum or media channel.').toJSON()] });
          return;
        }

        setMsgLogChannel(guildId, channelId);

        const on = allKinds(guildId);
        const active = [...LOG_TYPES.filter(k => on[k]).map(k => `\`${k}\``), getMsgLogConfig(guildId)?.log_bot && '`bot`'].filter(Boolean);
        const forum = [15, 16].includes(Number(logCh.type));

        await message.reply({
          embeds: [
            Embed.success('Log Channel Set')
              .setDescription(`Logs will be posted to <#${channelId}>${forum ? ', in one post per group (Messages, Members, Voice and so on)' : ''}. A group with its own channel (\`${PREFIX}modlog logchannel\`) goes there instead.`)
              .addFields({
                name:  '📋  Active Log Types',
                value: active.length
                  ? active.join('  ·  ')
                  : `Nothing enabled yet. Use \`${PREFIX}modlog enable <type>\` to add some.`,
                inline: false,
              })
              .toJSON(),
          ],
        });
        return;
      }

      // ── enable <type> ─────────────────────────────────────
      case 'enable':
      case 'on':
      case 'disable':
      case 'off': {
        const turnOn = ['enable', 'on'].includes(sub.toLowerCase());
        const word = rest[0]?.toLowerCase();
        if (word === 'bot' || word === 'bots_messages') {
          setMsgLogToggle(guildId, 'bot', turnOn);
          await message.reply({ embeds: [Embed.success(`Bots ${turnOn ? 'Included' : 'Left Out'}`).setDescription(`Bots' messages and voice activity ${turnOn ? 'are now logged too' : 'are no longer logged'}.`).toJSON()] });
          return;
        }
        const kinds = kindsFor(word);
        if (!kinds) {
          await message.reply({
            embeds: [
              Embed.warning('Invalid Type')
                .setDescription(
                  `\`${word ?? '(none)'}\` is not a log type or group.\n\n` +
                  `Usage: \`${PREFIX}modlog ${turnOn ? 'enable' : 'disable'} <type | group | all>\`\n\n${typesHelp()}\n\`bot\`: include bots`
                )
                .toJSON(),
            ],
          });
          return;
        }

        for (const k of kinds) setKind(guildId, k, turnOn);
        const needsAudit = turnOn && kinds.some(k => KIND[k].audit);
        const label = kinds.length === 1 ? KIND[kinds[0]].label : word === 'all' ? 'Every log' : LOG_GROUPS[GROUP_WORDS[word]].label;
        await message.reply({
          embeds: [Embed.success(`${label}: ${turnOn ? 'On' : 'Off'}`).setDescription(
            `${kinds.map(k => `\`${k}\``).join(' ')} ${turnOn ? 'will now be logged' : 'will no longer be logged'}.` +
            (needsAudit ? '\n-# Some of these only come from the audit log, so Bloo needs the **View Audit Log** permission to see them. With it, every log can also say who did it.' : '') +
            `\n-# \`${PREFIX}modlog status\` shows everything.`
          ).toJSON()],
        });
        return;
      }

      // ── ignore <#ch> ──────────────────────────────────────
      case 'ignore': {
        const channelId = parseChannelId(rest[0]);
        if (!channelId) {
          await message.reply({
            embeds: [
              Embed.warning('Missing Channel')
                .setDescription(
                  `Mention the channel to exclude from logging.\n\n` +
                  `Usage: \`${PREFIX}modlog ignore <#channel>\`\n` +
                  `-# Useful for staff chat, bot command channels, etc.`
                )
                .toJSON(),
            ],
          });
          return;
        }

        addIgnoredChannel(guildId, channelId);
        const ignoredIds = getIgnoredChannels(guildId);

        await message.reply({
          embeds: [
            Embed.success('Channel Ignored')
              .setDescription(`<#${channelId}> will no longer be logged.`)
              .addFields({
                name:  `🚫  All Ignored Channels (${ignoredIds.length})`,
                value: ignoredIds.map(id => `<#${id}>`).join('\n') || '*None*',
                inline: false,
              })
              .toJSON(),
          ],
        });
        return;
      }

      // ── unignore <#ch> ────────────────────────────────────
      case 'unignore': {
        const channelId = parseChannelId(rest[0]);
        if (!channelId) {
          await message.reply({
            embeds: [
              Embed.warning('Missing Channel')
                .setDescription(
                  `Mention the channel to re-enable logging for.\n\n` +
                  `Usage: \`${PREFIX}modlog unignore <#channel>\`\n` +
                  `-# Run \`${PREFIX}modlog ignored\` to see the current ignore list.`
                )
                .toJSON(),
            ],
          });
          return;
        }

        removeIgnoredChannel(guildId, channelId);
        const ignoredIds = getIgnoredChannels(guildId);

        await message.reply({
          embeds: [
            Embed.success('Channel Un-ignored')
              .setDescription(`<#${channelId}> will now be logged again.`)
              .addFields({
                name:  `🚫  Remaining Ignored Channels (${ignoredIds.length})`,
                value: ignoredIds.length
                  ? ignoredIds.map(id => `<#${id}>`).join('\n')
                  : '*None, all channels are now logged*',
                inline: false,
              })
              .toJSON(),
          ],
        });
        return;
      }

      // ── ignored ───────────────────────────────────────────
      case 'ignored': {
        const ignoredIds = getIgnoredChannels(guildId);
        await message.reply({
          embeds: [
            Embed.info(`🚫  Ignored Channels (${ignoredIds.length})`)
              .setDescription(
                ignoredIds.length
                  ? ignoredIds.map(id => `<#${id}>`).join('\n')
                  : `*No channels are currently ignored. All messages are logged.*\n\n` +
                    `-# Use \`${PREFIX}modlog ignore <#channel>\` to exclude a channel.`
              )
              .toJSON(),
          ],
        });
        return;
      }

      // ── fallback / help ───────────────────────────────────
      default:
        await message.reply({
          embeds: [
            Embed.info('📋  Message Logger: Reference')
              .setDescription('Configure which events are recorded, where they go, and which channels to skip.')
              .addFields(
                { name: `\`${PREFIX}modlog channel <#channel>\``, value: 'Set the channel where log events are posted',       inline: false },
                { name: `\`${PREFIX}modlog channel off\``,         value: 'Disable logging (settings preserved)',              inline: false },
                { name: `\`${PREFIX}modlog enable <type | group | all>\``, value: 'Turn logging on for one kind, a whole group, or everything', inline: false },
                { name: `\`${PREFIX}modlog disable <type | group | all>\``, value: 'Turn it off again',                       inline: false },
                { name: `\`${PREFIX}modlog logchannel <group | all> <#channel | off>\``, value: 'Give a group its own channel. A forum gets one post per group.', inline: false },
                { name: `\`${PREFIX}modlog ignore <#channel>\``,   value: 'Exclude a channel from logging (staff chat, etc)', inline: false },
                { name: `\`${PREFIX}modlog unignore <#channel>\``, value: 'Re-enable logging for an ignored channel',         inline: false },
                { name: `\`${PREFIX}modlog ignored\``,             value: 'List all currently ignored channels',              inline: false },
                { name: `\`${PREFIX}modlog style logs <detailed | minimal | embed>\``, value: 'How every log looks: plain text, one line, or embed cards', inline: false },
                { name: `\`${PREFIX}modlog status\``,              value: 'Show full configuration (default)',                inline: false },
                { name: 'Types and groups', value: `${typesHelp()}\n\`bot\`: include bots`.slice(0, 1024), inline: false },
              )
              .toJSON(),
          ],
        });
    }
  },
};