import { EmbedBuilder } from '@fluxerjs/core';
import { Embed, COLORS } from '../../config/embeds.js';
import { addFeed, removeFeed, listFeeds, setFeedEnabled, updateFeed, refreshFeedNow, getFeedAlert, setFeedAlert, clearFeedAlert } from '../../handlers/webhookPoller.js';
import { Permissions } from '../../config/guildPermissions.js';
import { getGuildChannel } from '../../utils/channelGuard.js';
import { FEED_CHANNEL_TYPES, MESSAGE_CHANNEL_TYPES, forumTagsForFeed, feedTagIds, setFeedTags, setFeedCategoryMatch, MAX_POST_TAGS } from '../../handlers/webhookPoller.js';

// Feeds post in text (0), announcement (5), forum (15) and media (16) channels; alerts need 0 or 5.
const NOT_TEXT = "Feeds can post in text, announcement, forum and media channels, not voice channels, categories or links.";
const NOT_MESSAGE = "Alerts need a text or announcement channel.";
import { missingPermissions } from '../../utils/channelPermissions.js';

const MAX_NAME = 80;
const looksLikeFeed = s => /^(https?:\/\/|twitter:|x:)/i.test(s ?? '');

// b!webhook add <name> <url> #channel [minutes]. Arguments arrive split on
// spaces, so a name with spaces has to be put back together. Quoted names
// work ("Mr Potato Head", including the curly quotes phones insert), and so
// do unquoted ones: everything before the feed address is the name.
export function parseAddArgs(words) {
  const text = words.join(' ').trim();
  const quoted = text.match(/^["“'‘](.+?)["”'’]\s+(.*)$/s);
  if (quoted) {
    const [url, ...rest] = quoted[2].trim().split(/\s+/);
    return { name: quoted[1].trim(), url, rest };
  }
  const at = words.findIndex(looksLikeFeed);
  if (at > 0) return { name: words.slice(0, at).join(' ').trim(), url: words[at], rest: words.slice(at + 1) };
  // No recognisable address: keep the old one-word-name reading.
  return { name: words[0], url: words[1], rest: words.slice(2) };
}

export default {
  name: 'webhook',
  aliases: ['feed', 'rss'],
  description: 'Post new items from RSS, YouTube and other feeds into a channel automatically.',
  example: '{prefix}webhook add News https://blog.example.com/feed.xml #news 30\n{prefix}webhook list\n{prefix}webhook ping 3 @News\n{prefix}webhook tags 3 Updates, News\n{prefix}webhook check 3\n{prefix}webhook alert #mod-logs @Moderators',
  usage: '{prefix}webhook <add|edit|ping|check|alert|remove|list|enable|disable> [args]\n{prefix}webhook tags <id> [tag, tag | off | match on|off]',
  requiredPermission: Permissions.BAN_MEMBERS,

  cooldown: 5,

  async execute({ message, args, prefix, client }) {
    const guildId = message.guildId;
    const sub     = args[0]?.toLowerCase();

    if (!sub || sub === 'list') {
      const feeds = listFeeds(guildId);
      if (!feeds.length) return message.reply({ embeds: [Embed.info('No feeds configured.').toJSON()] });

      const lines = feeds.map(f =>
        `**#${f.id}** \`${f.name}\`: ${f.enabled ? '✅' : '❌'} | every ${f.interval_m}m | <#${f.channel_id}>`
      );
      return message.reply({ embeds: [Embed.info(lines.join('\n'), 'Feed Subscriptions').toJSON()] });
    }

    // b!webhook alert #channel [@role] | off: where Bloo says a feed paused
    // itself, pinging that role, so staff can turn it back on.
    if (sub === 'alert') {
      const raw = args[1]?.toLowerCase();
      if (raw === 'off') {
        return message.reply({ embeds: [(clearFeedAlert(guildId)
          ? Embed.success('Feed alerts are off. A paused feed is announced in its own channel again.')
          : Embed.info('Feed alerts weren\'t set.')).toJSON()] });
      }
      if (!raw) {
        const a = getFeedAlert(guildId);
        return message.reply({ embeds: [Embed.info(
          (a ? `When a feed pauses itself, Bloo posts in <#${a.channel_id}>${a.role_id ? ` and pings <@&${a.role_id}>` : ''}.` : 'No feed alert channel is set, so a paused feed is announced in its own channel.') +
          `\n\n\`${prefix}webhook alert #channel [@role]\` · \`${prefix}webhook alert off\``, 'Feed alerts').toJSON()] });
      }
      const channelId = args[1].match(/^<#(\d+)>$/)?.[1] ?? (/^\d{15,25}$/.test(args[1]) ? args[1] : null);
      const roleArg = args[2];
      const roleId = roleArg ? (roleArg.match(/^<@&(\d+)>$/)?.[1] ?? (/^\d{15,25}$/.test(roleArg) ? roleArg : null)) : null;
      if (!channelId || (roleArg && !roleId)) return message.reply({ embeds: [Embed.warning(`Usage: \`${prefix}webhook alert #channel [@role]\` or \`${prefix}webhook alert off\``).toJSON()] });
      const alertCh = await getGuildChannel(client, guildId, channelId);
      if (!alertCh) return message.reply({ embeds: [Embed.danger('That channel is not in this server.').toJSON()] });
      if (!MESSAGE_CHANNEL_TYPES.has(alertCh.type)) return message.reply({ embeds: [Embed.danger(NOT_MESSAGE).toJSON()] });
      setFeedAlert(guildId, channelId, roleId);
      return message.reply({ embeds: [Embed.success(`When a feed pauses itself, Bloo will post in <#${channelId}>${roleId ? ` and ping <@&${roleId}>` : ''}, with the command to turn it back on.`).toJSON()] });
    }

    if (sub === 'add') {
      // !webhook add <name> <url> #channel [interval_m]
      // url also accepts twitter:<handle> or x:<handle> for X/Twitter via
      // TwitterAPI.io (requires TWITTERAPI_KEY in .env), since X has no
      // native RSS and free scraping bridges (Nitter, RSSHub) are unreliable.
      const parsed    = parseAddArgs(args.slice(1));
      const { name, url } = parsed;
      const channelId = parsed.rest[0]?.replace(/\D/g, '');
      const interval  = parsed.rest[1] === undefined ? 30 : parseInt(parsed.rest[1], 10);

      if (!name || !url || !channelId) {
        return message.reply({ embeds: [Embed.warning(
          `Usage: \`${prefix}webhook add <name> <url|twitter:handle> #channel [interval_minutes]\`\n` +
          `The name can be several words, e.g. \`${prefix}webhook add "Mr Potato Head" https://example.com/feed.xml #news\`.`
        ).toJSON()] });
      }
      if (name.length > MAX_NAME) {
        return message.reply({ embeds: [Embed.warning(`Feed names can be up to ${MAX_NAME} characters.`).toJSON()] });
      }
      // Same bounds and cap the dashboard enforces (dashboard/routes/webhooks.js).
      if (!Number.isFinite(interval) || interval < 5 || interval > 43200) {
        return message.reply({ embeds: [Embed.warning('Interval must be between 5 and 43200 minutes.').toJSON()] });
      }
      if (listFeeds(guildId).length >= 20) {
        return message.reply({ embeds: [Embed.warning('This server already has the maximum of 20 feeds. Remove one first.').toJSON()] });
      }
      const addCh = await getGuildChannel(client, guildId, channelId);
      if (!addCh) {
        return message.reply({ embeds: [Embed.danger('That channel is not in this server.').toJSON()] });
      }
      if (!FEED_CHANNEL_TYPES.has(addCh.type)) {
        return message.reply({ embeds: [Embed.danger(NOT_TEXT).toJSON()] });
      }
      // Bloo needs to be able to post there, after the channel's own
      // overrides, not just server-wide (announcement channels usually
      // block @everyone, and that block applies to Bloo too).
      const missing = await missingPermissions(p => client.rest.get(p), guildId, channelId, client.user?.id);
      if (missing?.length) {
        return message.reply({ embeds: [Embed.warning(
          `I can't post in <#${channelId}> yet. I'm missing: **${missing.join('**, **')}**.\n\n` +
          `Server-wide permissions aren't enough when the channel has its own settings. Open the channel's **Permissions**, add my role, allow those, then run this again.`,
          'Missing permissions'
        ).toJSON()] });
      }

      const id = addFeed(guildId, name, url, channelId, interval, null, message.author.id);
      return message.reply({ embeds: [Embed.success(`Feed **${name}** added (ID: #${id}). Checking every ${interval}m.`).toJSON()] });
    }

    // ── edit / ping / check: the rest of the dashboard's feed controls ──────
    //   b!webhook edit <id> name|url|channel|interval <value>
    //   b!webhook ping <id> @role|off
    //   b!webhook check <id>      check now instead of waiting for the interval
    // b!webhook tags <id>                       list the forum's tags and what's set
    // b!webhook tags <id> News, Patch Notes     tags on every post (up to 5, names or IDs)
    // b!webhook tags <id> off                   no fixed tags
    // b!webhook tags <id> match on|off          also add tags matching each item's categories
    if (sub === 'tags') {
      const id = parseInt(args[1], 10);
      const feed = id ? listFeeds(guildId).find(f => f.id === id) : null;
      if (!feed) return message.reply({ embeds: [Embed.warning(`Give a feed ID from \`${prefix}webhook list\`.`).toJSON()] });
      const { isForum, tags } = await forumTagsForFeed(client, feed);
      if (!isForum) return message.reply({ embeds: [Embed.warning(`Feed #${id} posts in <#${feed.channel_id}>, which isn't a forum or media channel, so it has no tags. Move it with \`${prefix}webhook edit ${id} channel #forum\`.`).toJSON()] });
      const rest = args.slice(2).join(' ').trim();
      const nameOf = tid => tags.find(t => t.id === tid)?.name ?? tid;

      if (!rest) {
        const set = feedTagIds(feed).filter(t => tags.some(x => x.id === t));
        return message.reply({ embeds: [Embed.info(
          `**Forum tags:** ${tags.length ? tags.map(t => `\`${t.name}\``).join(', ') : 'none yet (add some in the forum\'s settings)'}\n` +
          `**On every post:** ${set.length ? set.map(t => `\`${nameOf(t)}\``).join(', ') : 'none'}\n` +
          `**Match item categories:** ${feed.match_categories ? 'on' : 'off'}\n\n` +
          `Set: \`${prefix}webhook tags ${id} News, Patch Notes\` · clear: \`${prefix}webhook tags ${id} off\` · categories: \`${prefix}webhook tags ${id} match on\``,
          `Feed #${id} tags`).toJSON()] });
      }

      const matchArg = rest.match(/^match\s+(on|off)$/i);
      if (matchArg) {
        const on = matchArg[1].toLowerCase() === 'on';
        setFeedCategoryMatch(guildId, id, on);
        return message.reply({ embeds: [Embed.success(on
          ? `**${feed.name}** now also adds any forum tag whose name matches one of the item's categories.`
          : `**${feed.name}** no longer matches item categories to tags.`).toJSON()] });
      }

      if (rest.toLowerCase() === 'off') {
        setFeedTags(guildId, id, []);
        return message.reply({ embeds: [Embed.success(`**${feed.name}** no longer puts fixed tags on its posts.${feed.match_categories ? ' Category matching is still on.' : ''}`).toJSON()] });
      }

      const wanted = rest.split(',').map(w => w.trim()).filter(Boolean);
      const picked = [], unknown = [];
      for (const w of wanted) {
        const t = tags.find(x => x.id === w || x.name.toLowerCase() === w.toLowerCase());
        if (t) { if (!picked.includes(t.id)) picked.push(t.id); } else unknown.push(w);
      }
      if (unknown.length) return message.reply({ embeds: [Embed.warning(`This forum has no tag called ${unknown.map(u => `\`${u}\``).join(', ')}. Its tags: ${tags.map(t => `\`${t.name}\``).join(', ') || 'none'}.`).toJSON()] });
      if (picked.length > MAX_POST_TAGS) return message.reply({ embeds: [Embed.warning(`A post can have up to ${MAX_POST_TAGS} tags.`).toJSON()] });
      setFeedTags(guildId, id, picked);
      return message.reply({ embeds: [Embed.success(`New posts from **${feed.name}** will be tagged ${picked.map(t => `\`${nameOf(t)}\``).join(', ')}.${feed.enabled ? '' : ` The feed is paused: \`${prefix}webhook enable ${id}\` to resume it.`}`).toJSON()] });
    }

    if (sub === 'edit' || sub === 'ping' || sub === 'check') {
      const id = parseInt(args[1], 10);
      const feed = id ? listFeeds(guildId).find(f => f.id === id) : null;
      if (!feed) return message.reply({ embeds: [Embed.warning(`Give a feed ID from \`${prefix}webhook list\`.`).toJSON()] });

      if (sub === 'check') {
        const r = await refreshFeedNow(client, id);
        return message.reply({ embeds: [(r.ok ? Embed.success : Embed.warning)(
          r.ok ? (r.posted ? `Checked feed #${id}: posted ${r.posted} new item${r.posted === 1 ? '' : 's'}.` : `Checked feed #${id}: nothing new.`)
               : `Feed #${id} couldn't be checked: ${r.reason}.`).toJSON()] });
      }

      if (sub === 'ping') {
        const raw = args[2];
        const roleId = raw?.toLowerCase() === 'off' ? null : raw?.match(/^<@&(\d+)>$/)?.[1] ?? (/^\d{15,25}$/.test(raw ?? '') ? raw : undefined);
        if (roleId === undefined) return message.reply({ embeds: [Embed.warning(`Usage: \`${prefix}webhook ping <id> @role\` or \`off\``).toJSON()] });
        updateFeed(guildId, id, { pingRoleId: roleId });
        return message.reply({ embeds: [Embed.success(roleId ? `New posts from **${feed.name}** will ping <@&${roleId}>.` : `**${feed.name}** no longer pings a role.`).toJSON()] });
      }

      // edit
      const field = args[2]?.toLowerCase();
      const rest = args.slice(3);
      const usage = `Usage: \`${prefix}webhook edit <id> name|url|channel|interval <value>\``;
      if (field === 'name') {
        const name = rest.join(' ').trim().replace(/^["“'‘](.*)["”'’]$/, '$1');
        if (!name) return message.reply({ embeds: [Embed.warning(usage).toJSON()] });
        if (name.length > MAX_NAME) return message.reply({ embeds: [Embed.warning(`Feed names can be up to ${MAX_NAME} characters.`).toJSON()] });
        updateFeed(guildId, id, { name });
        return message.reply({ embeds: [Embed.success(`Feed #${id} renamed to **${name}**.`).toJSON()] });
      }
      if (field === 'url') {
        if (!looksLikeFeed(rest[0])) return message.reply({ embeds: [Embed.warning('Give a feed address starting with http(s)://, or twitter:handle.').toJSON()] });
        updateFeed(guildId, id, { url: rest[0] });
        return message.reply({ embeds: [Embed.success(`Feed #${id} now reads from ${rest[0]}.`).toJSON()] });
      }
      if (field === 'channel') {
        const channelId = rest[0]?.replace(/\D/g, '');
        const editCh = channelId ? await getGuildChannel(client, guildId, channelId) : null;
        if (!editCh) return message.reply({ embeds: [Embed.danger('Mention a channel in this server.').toJSON()] });
        if (!FEED_CHANNEL_TYPES.has(editCh.type)) return message.reply({ embeds: [Embed.danger(NOT_TEXT).toJSON()] });
        const missing = await missingPermissions(p => client.rest.get(p), guildId, channelId, client.user?.id);
        if (missing?.length) return message.reply({ embeds: [Embed.warning(`I can't post in <#${channelId}> yet. I'm missing: **${missing.join('**, **')}**.`, 'Missing permissions').toJSON()] });
        updateFeed(guildId, id, { channelId });
        return message.reply({ embeds: [Embed.success(`Feed #${id} now posts in <#${channelId}>.`).toJSON()] });
      }
      if (field === 'interval') {
        const m = parseInt(rest[0], 10);
        if (!Number.isFinite(m) || m < 5 || m > 43200) return message.reply({ embeds: [Embed.warning('Interval must be between 5 and 43200 minutes.').toJSON()] });
        updateFeed(guildId, id, { intervalM: m });
        return message.reply({ embeds: [Embed.success(`Feed #${id} is now checked every ${m} minutes.`).toJSON()] });
      }
      return message.reply({ embeds: [Embed.warning(usage).toJSON()] });
    }

    if (sub === 'remove') {
      const id = parseInt(args[1], 10);
      if (!id) return message.reply({ embeds: [Embed.warning('Provide a feed ID.').toJSON()] });
      removeFeed(guildId, id);
      return message.reply({ embeds: [Embed.success(`Feed #${id} removed.`).toJSON()] });
    }

    if (sub === 'enable' || sub === 'disable') {
      const id      = parseInt(args[1], 10);
      const enabled = sub === 'enable';
      if (!id) return message.reply({ embeds: [Embed.warning('Provide a feed ID.').toJSON()] });
      if (enabled) {
        const feed = listFeeds(guildId).find(f => f.id === id);
        const missing = feed && await missingPermissions(p => client.rest.get(p), guildId, feed.channel_id, client.user?.id);
        if (missing?.length) {
          return message.reply({ embeds: [Embed.warning(
            `Feed #${id} would fail again: I'm missing **${missing.join('**, **')}** in <#${feed.channel_id}>.\n\n` +
            `Open the channel's **Permissions**, add my role, allow those, then run \`${prefix}webhook enable ${id}\` again.`,
            'Missing permissions'
          ).toJSON()] });
        }
      }
      setFeedEnabled(guildId, id, enabled);
      return message.reply({ embeds: [Embed.success(`Feed #${id} ${enabled ? 'enabled' : 'disabled'}.`).toJSON()] });
    }

    await message.reply({ embeds: [Embed.info([
      `\`${prefix}webhook add "Patch Notes" https://example.com/feed.xml #news\` follow a feed (add a number of minutes at the end to check less often)`,
      `\`${prefix}webhook list\` your feeds, with each one's number`,
      `\`${prefix}webhook ping 3 @Updates\` ping a role for new posts (\`off\` to stop)`,
      `\`${prefix}webhook edit 3 channel #other\` change a feed's name, url, channel or interval`,
      `\`${prefix}webhook check 3\` check it right now`,
      `\`${prefix}webhook disable 3\` / \`enable 3\` pause or resume it · \`${prefix}webhook remove 3\` delete it`,
      `\`${prefix}webhook alert #mod-alerts @Mods\` where to say when a feed pauses itself`,
    ].join('\n'), '📡 Feeds').toJSON()] });
  },
};
