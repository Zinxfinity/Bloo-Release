// ============================================================
//  commands/fun/confess.js
//
//  !confess setup #channel       , set confession channel
//  !confess moderation <on|off>  , require mod approval before posting
//  !confess replies <on|off>     , allow anon replies
//  !confess modchannel #channel  , where pending confessions go
//  !confess tag [name|off]       , forum confession channels: the tag on each post
//  !confess approve <id>         , approve a pending confession
//  !confess deny <id>            , deny without posting
//  !confess pending              , list awaiting approval
//  !confess blacklist add/remove <@user>
//  !confess reveal <id>          , Server Owner only: reveal author (logged)
//  !confess inserver <on|off>    , allow confessing in the server
//  !confess showauthor <on|off>  , reviewers see who sent it (Server Owner to turn on)
//  !confess status               , show config
//
//  User flow, in the server:
//    !confess <message>
//    !confess reply <confessionNumber> <reply>
//
//  User flow, DMing the bot (the prefix is optional):
//    confess <guildId> <message>
//    confessreply <guildId> <confessionNumber> <reply>
//
//  handleConfessDM() and handleServerConfession() are exported and called
//  from messageCreate
// ============================================================

import { EmbedBuilder } from '@fluxerjs/core';
import { Embed, COLORS } from '../../config/embeds.js';
import { resolveAccess, checkCommandAccess } from '../../handlers/commandPermissions.js';
import { Permissions } from '../../config/guildPermissions.js';
import { getPrefix } from '../../handlers/guildSettings.js';
import { resolveAlias } from '../../handlers/aliasSystem.js';
import { isShadowBanned } from '../../handlers/shadowBan.js';
import {
  getConfessionConfig, setConfessionConfig,
  blacklistConfessionUser, unblacklistConfessionUser,
  getPendingConfessions, revealConfessionAuthor,
  approveConfession, denyConfession, ConfessionError,
  submitConfession, hideConfessionDelete, unhideConfessionDelete,
  CONFESSION_COLOR, CONFESSION_CHANNEL_TYPES, REVIEW_CHANNEL_TYPES, confessionForumInfo,
} from '../../handlers/confessionSystem.js';
import { getGuildChannel } from '../../utils/channelGuard.js';

const AUTHOR_SEEN_NOTE = 'Staff who review confessions here can see who sent them. They stay anonymous to everyone else.';
const CONFIRM_TITLE = 'Not Sent Yet';
const CONFIRM_TEXT = 'Staff who review confessions in that server can see who sent each one. You stay anonymous to everyone else.\n\nIf you\'re happy with that, send it again within the hour and it will go through.';

const outcomeEmbed = ({ id, status, authorVisible }, replyTo) => (status === 'confirm'
  ? Embed.warning(CONFIRM_TITLE).setDescription(CONFIRM_TEXT)
  : status === 'pending'
  ? Embed.success(replyTo ? 'Reply Submitted' : 'Confession Submitted').setDescription(`It's waiting for moderator approval and will be posted once reviewed.${authorVisible ? `\n\n${AUTHOR_SEEN_NOTE}` : ''}`)
  : Embed.success(replyTo ? 'Reply Posted' : 'Confession Posted').setDescription(replyTo
    ? `Your reply to confession #${replyTo} has been posted anonymously as **#${id}**.`
    : `Your confession has been posted anonymously as **#${id}**.`)
).toJSON();

// ── DM handler ────────────────────────────────────────────────
// Takes "confess ..." with or without a command prefix, since members often
// type b!confess out of habit. Returns false for any other DM.
const DM_CONFESS = /^(?:\S{0,7}[^\w\s])?\s*(confessreply|confess(?:ions?)?)(?:\s+([\s\S]*))?$/i;
const SERVER_ID = /^\d{17,20}$/;

export async function handleConfessDM(message, client) {
  if (message.author.bot) return false;
  const match = message.content.trim().match(DM_CONFESS);
  if (!match) return false;

  const prefix = process.env.PREFIX || 'b!';
  const reply = embed => message.reply({ embeds: [embed.toJSON ? embed.toJSON() : embed] }).catch(() => {});
  const isReply = match[1].toLowerCase() === 'confessreply';
  const [, guildId = '', replyNumber, text = ''] = (match[2] ?? '').match(
    isReply ? /^(\S+)\s+(\S+)\s+([\s\S]+)$/ : /^(\S+)(?:\s+())([\s\S]*)$/,
  ) ?? [];

  const format = isReply
    ? '`confessreply <server_id> <confession_number> <your reply>`'
    : '`confess <server_id> <your confession>`';
  if (!SERVER_ID.test(guildId) || !text.trim()) {
    await reply(Embed.info(
      `Send it to me in this format:\n${format}\n\n` +
      `Staff or \`${prefix}confess\` in the server can give you the server ID. You can also type \`${prefix}confess <your confession>\` in the server itself.`,
      'How to Confess',
    ));
    return true;
  }

  const replyTo = isReply ? parseInt(replyNumber, 10) : null;
  if (isReply && !replyTo) {
    await reply(Embed.warning('Format').setDescription(format));
    return true;
  }

  try {
    await reply(outcomeEmbed(await submitConfession(client, guildId, message.author.id, text.trim(), replyTo, { fromDm: true }), replyTo));
  } catch (err) {
    if (!(err instanceof ConfessionError)) throw err;
    await reply(Embed.warning('Not Sent').setDescription(err.message));
  }
  return true;
}

// ── Typed in the server ───────────────────────────────────────
// Runs before XP, the message log and everything else in messageCreate,
// because each of those would record who wrote it. Returns true when the
// message was a confession, so messageCreate stops there.
const STAFF_SUBS = {
  enable: 1, disable: 1, status: 1, pending: 1, help: 1,
  setup: 2, modchannel: 2, moderation: 2, replies: 2, inserver: 2, showauthor: 2, approve: 2, deny: 2, reveal: 2,
};

// Staff commands have a fixed length, so "b!confess deny everything I said"
// can still be a confession. A short slip like "b!confess setup general"
// reaches the staff command, which rejects it, and never gets posted.
function isCommandForm(args) {
  const sub = args[0]?.toLowerCase();
  if (sub === 'blacklist') return args.length <= 3 && ['add', 'remove'].includes(args[1]?.toLowerCase());
  // One word at most, so a confession like "tag you're it" still posts.
  if (sub === 'tag') return args.length === 1 || args.length === 2;
  return args.length === STAFF_SUBS[sub];
}

function confessionText(client, message) {
  const prefix = getPrefix(message.guildId);
  const content = message.content;
  if (!content?.startsWith(prefix)) return null;

  const body = content.slice(prefix.length).trim();
  const [word] = body.split(/\s+/, 1);
  if (!word) return null;
  const name = word.toLowerCase();
  const isConfess = client.commands.get(name)?.name === 'confess' || (!client.commands.has(name) && resolveAlias(message.guildId, name) === 'confess');
  if (!isConfess) return null;

  const text = body.slice(word.length).trim();
  if (!text || isCommandForm(text.split(/\s+/))) return null;
  return text;
}

async function dmMember(client, userId, embed) {
  try {
    const dm = await client.rest.post('/users/@me/channels', { body: { recipient_id: userId } });
    await client.rest.post(`/channels/${dm.id}/messages`, { body: { embeds: [embed] } });
    return true;
  } catch { return false; }
}

// Tells the member by DM. If their DMs are closed, a short note that names
// nobody and clears itself, so a refused confession doesn't vanish unexplained.
async function tellMember(client, message, title, reason, extra = '') {
  const sent = await dmMember(client, message.author.id, Embed.warning(title).setDescription(reason + extra).toJSON());
  if (sent) return;
  const note = await client.rest.post(`/channels/${message.channelId}/messages`, {
    body: { embeds: [Embed.warning(title).setDescription(reason).toJSON()], allowed_mentions: { parse: [] } },
  }).catch(() => null);
  if (note?.id) setTimeout(() => client.rest.delete(`/channels/${message.channelId}/messages/${note.id}`).catch(() => {}), 8000);
}

export async function handleServerConfession(client, message) {
  let text;
  try { text = confessionText(client, message); } catch { return false; }
  if (text === null) return false;

  const { guildId, id: messageId } = message;
  const userId = message.author.id;

  // Nothing is posted unless the message is gone, because a confession left
  // sitting in the channel would have the member's name right on it.
  hideConfessionDelete(messageId);
  try {
    await message.delete();
  } catch {
    unhideConfessionDelete(messageId);
    await message.reply({ embeds: [Embed.warning('Not Posted').setDescription('Bloo couldn\'t remove your message, so your confession wasn\'t posted. Please delete it yourself. Staff need to give Bloo the Manage Messages permission here.').toJSON()] }).catch(() => {});
    return true;
  }

  try {
    if (await isShadowBanned(guildId, userId)) return true;

    const yourText = `\n\nWhat you wrote:\n>>> ${text.slice(0, 1800)}`;
    if (checkCommandAccess(guildId, userId, 'confess', null).disabled) {
      await tellMember(client, message, 'Not Sent', 'Confessions are turned off in that server.', yourText);
      return true;
    }
    const cfg = getConfessionConfig(guildId);
    if (cfg.enabled && !cfg.allow_in_server) {
      await tellMember(client, message, 'Not Sent', `This server only takes confessions by DM. Send Bloo this:\n\`confess ${guildId} <your confession>\``, yourText);
      return true;
    }

    const replyMatch = text.match(/^reply\s+(\d+)\s+([\s\S]+)$/i);
    const replyTo = replyMatch ? parseInt(replyMatch[1], 10) : null;
    const result = await submitConfession(client, guildId, userId, replyMatch ? replyMatch[2] : text, replyTo);
    // Their message is already gone, so the warning carries what they wrote.
    if (result.status === 'confirm') await tellMember(client, message, CONFIRM_TITLE, CONFIRM_TEXT, yourText);
    else await dmMember(client, userId, outcomeEmbed(result, replyTo));
  } catch (err) {
    if (!(err instanceof ConfessionError)) throw err;
    await tellMember(client, message, 'Not Sent', err.message, `\n\nWhat you wrote:\n>>> ${text.slice(0, 1800)}`);
  }
  return true;
}

function howToEmbed(guildId, PREFIX, cfg) {
  if (!cfg.enabled || !cfg.channel_id) {
    return Embed.info('Confessions aren\'t turned on in this server yet. Staff can set them up with `' + PREFIX + 'confess setup #channel`.', '💜  Confessions');
  }
  const inServer = cfg.allow_in_server
    ? `**In the server:** \`${PREFIX}confess <your confession>\`\nBloo removes your message straight away and posts it anonymously. People in the channel might still spot it first, so a DM is the most private way.\n\n`
    : '';
  const replies = !cfg.allow_replies ? '' : cfg.allow_in_server
    ? `\n\n**Reply anonymously:** \`${PREFIX}confess reply <number> <your reply>\` or by DM: \`confessreply ${guildId} <number> <your reply>\``
    : `\n\n**Reply anonymously by DM:** \`confessreply ${guildId} <number> <your reply>\``;
  const seen = cfg.show_author && cfg.moderation && cfg.mod_channel_id ? `\n\n**Please note:** ${AUTHOR_SEEN_NOTE}` : '';
  return Embed.info(`${inServer}**By DM to Bloo:** \`confess ${guildId} <your confession>\`${replies}${seen}`, '💜  How to Confess');
}

// ── Command ───────────────────────────────────────────────────
export default {
  name: 'confess',
  aliases: ['confession', 'confessions'],
  description: 'Post an anonymous confession here or by DM to Bloo. Anyone can confess. Setting it up, reviewing and blocking need Ban Members.',
  example: '{prefix}confess I still sleep with a night light\n{prefix}confess reply 12 Same here, no shame\n{prefix}confess setup #confessions\n{prefix}confess modchannel #confession-review\n{prefix}confess moderation on\n{prefix}confess approve 7\n{prefix}confess status',
  usage: '{prefix}confess <your confession>\n{prefix}confess reply <number> <your reply>\n{prefix}confess setup #channel\n{prefix}confess <enable|disable>\n{prefix}confess modchannel #channel\n{prefix}confess tag [name | off]\n{prefix}confess moderation <on|off>\n{prefix}confess replies <on|off>\n{prefix}confess inserver <on|off>\n{prefix}confess showauthor <on|off>\n{prefix}confess approve <id>\n{prefix}confess deny <id>\n{prefix}confess pending\n{prefix}confess blacklist <add|remove> <@user>\n{prefix}confess reveal <id>\n{prefix}confess status',
  category: 'fun',
  requiredPermission: null,
  internalAccess: true, // members can confess; staff subcommands gate themselves via resolveAccess

  cooldown: 3,

  async execute({ message, args, client, prefix }) {
    const PREFIX  = prefix ?? process.env.PREFIX ?? 'b!';
    const guildId = message.guildId;
    if (!guildId) return;

    const [sub, ...rest] = args;
    const cfg = getConfessionConfig(guildId);
    const isStaff = () => resolveAccess(client, guildId, message.author.id, 'confess', Permissions.BAN_MEMBERS);

    // handleServerConfession takes confessions before they get here, so what's
    // left is the bare command, help, or a staff subcommand.
    if (sub?.toLowerCase() === 'help' || (sub && !isCommandForm(args))) {
      await message.reply({ embeds: [howToEmbed(guildId, PREFIX, cfg).toJSON()] }).catch(() => {});
      return;
    }
    if (!await isStaff()) {
      const refusal = sub
        ? Embed.denied(`This needs Ban Members or the role set for this command. To send a confession, use \`${PREFIX}confess <your confession>\`.`)
        : howToEmbed(guildId, PREFIX, cfg);
      await message.reply({ embeds: [refusal.toJSON()] }).catch(() => {});
      return;
    }

    switch (sub?.toLowerCase()) {

      case 'setup': {
        const chId = rest[0]?.replace(/[<#>]/g, '');
        // Any word used to be saved as the channel, so every confession then failed.
        if (!/^\d{15,22}$/.test(chId ?? '')) { await message.reply({ embeds: [Embed.warning(`Usage: \`${PREFIX}confess setup #channel\``).toJSON()] }); return; }
        const setupCh = await getGuildChannel(client, guildId, chId);
        if (!setupCh) { await message.reply({ embeds: [Embed.warning('That channel isn\'t in this server.').toJSON()] }); return; }
        if (!CONFESSION_CHANNEL_TYPES.has(setupCh.type)) { await message.reply({ embeds: [Embed.warning('Confessions can go in a text, announcement, forum or media channel.').toJSON()] }); return; }
        setConfessionConfig(guildId, { channel_id: chId, enabled: 1 });
        const inForum = setupCh.type === 15 || setupCh.type === 16;
        await message.reply({
          embeds: [Embed.success('Confessions Set Up')
            .setDescription(
              `Confessions will be posted to <#${chId}>.${inForum ? ` It's a forum, so each confession gets its own post and its anonymous replies go inside it. If the forum needs a tag on every post, pick one with \`${PREFIX}confess tag <name>\`.` : ''}\n\n` +
              `Members can type \`${PREFIX}confess <their confession>\` here, or DM the bot:\n\`confess ${guildId} <their confession>\`\n\n` +
              `Replies:\n\`${PREFIX}confess reply <number> <reply>\` or by DM: \`confessreply ${guildId} <number> <reply>\`\n\n` +
              `Bloo needs Manage Messages wherever members confess, so it can remove their message. Turn that way off with \`${PREFIX}confess inserver off\`.`
            ).toJSON()],
        });
        break;
      }

      case 'inserver': {
        const value = rest[0]?.toLowerCase();
        if (value !== 'on' && value !== 'off') { await message.reply({ embeds: [Embed.warning(`Usage: \`${PREFIX}confess inserver <on|off>\``).toJSON()] }); return; }
        setConfessionConfig(guildId, { allow_in_server: value === 'on' ? 1 : 0 });
        await message.reply({ embeds: [Embed.success(`In-Server Confessions ${value === 'on' ? 'On' : 'Off'}`).setDescription(value === 'on'
          ? `Members can type \`${PREFIX}confess <their confession>\`. Bloo needs Manage Messages to remove it.`
          : 'Members can only confess by DM now. A confession typed in the server is removed and not posted.').toJSON()] }).catch(() => {});
        break;
      }

      case 'showauthor': {
        const value = rest[0]?.toLowerCase();
        if (value !== 'on' && value !== 'off') { await message.reply({ embeds: [Embed.warning(`Usage: \`${PREFIX}confess showauthor <on|off>\``).toJSON()] }); return; }
        if (value === 'off') {
          setConfessionConfig(guildId, { show_author: 0 });
          await message.reply({ embeds: [Embed.success('Reviewers No Longer See Authors').setDescription('This applies to new confessions. Any already waiting that were sent while it was on still show who sent them.').toJSON()] }).catch(() => {});
          return;
        }
        // Same bar as reveal, since this shows authors to everyone in the review channel.
        if (!await resolveAccess(client, guildId, message.author.id, 'confess', 'SERVER_OWNER')) {
          await message.reply({ embeds: [Embed.denied('Only the Server Owner can turn this on, because it shows confession authors to reviewers.').toJSON()] }).catch(() => {});
          return;
        }
        if (!cfg.moderation || !cfg.mod_channel_id) { await message.reply({ embeds: [Embed.warning(`This only works with approval on. Run \`${PREFIX}confess modchannel #channel\` and \`${PREFIX}confess moderation on\` first.`).toJSON()] }); return; }
        setConfessionConfig(guildId, { show_author: 1 });
        console.warn(`[CONFESS] Reviewers can now see authors in ${guildId}, turned on by ${message.author.id}`);
        await message.reply({ embeds: [Embed.success('Reviewers Can See Authors').setDescription(
          `New confessions show who sent them to everyone who can see <#${cfg.mod_channel_id}> and on the dashboard's Confessions page.\n\n` +
          'Members are told in the how-to, in their confirmation and on each posted confession. A member\'s first confession here is held back with a warning until they send it again. Everything sent before now stays hidden.'
        ).toJSON()] }).catch(() => {});
        break;
      }

      case 'enable': {
        if (!cfg.channel_id) { await message.reply({ embeds: [Embed.warning(`Pick a channel first: \`${PREFIX}confess setup #channel\``).toJSON()] }); return; }
        setConfessionConfig(guildId, { enabled: 1 });
        await message.reply({ embeds: [Embed.success('Confessions Enabled').toJSON()] }).catch(() => {});
        break;
      }

      case 'disable': {
        setConfessionConfig(guildId, { enabled: 0 });
        await message.reply({ embeds: [Embed.success('Confessions Disabled').toJSON()] }).catch(() => {});
        break;
      }

      case 'moderation': {
        const on = rest[0]?.toLowerCase() === 'on';
        // Without a review channel confessions were posted straight away, despite this saying otherwise.
        if (on && !cfg.mod_channel_id) { await message.reply({ embeds: [Embed.warning(`Pick a review channel first: \`${PREFIX}confess modchannel #channel\``).toJSON()] }); return; }
        setConfessionConfig(guildId, { moderation: on ? 1 : 0 });
        await message.reply({ embeds: [Embed.success(`Moderation ${on ? 'Enabled' : 'Disabled'}`).setDescription(on ? 'Confessions will be held for approval before posting.' : 'Confessions will post immediately.').toJSON()] }).catch(() => {});
        break;
      }

      case 'modchannel': {
        const chId = rest[0]?.replace(/[<#>]/g, '');
        // Any word used to be saved as the channel, so pending confessions went nowhere.
        if (!/^\d{15,22}$/.test(chId ?? '')) { await message.reply({ embeds: [Embed.warning(`Usage: \`${PREFIX}confess modchannel #channel\``).toJSON()] }); return; }
        const modCh = await getGuildChannel(client, guildId, chId);
        if (!modCh) { await message.reply({ embeds: [Embed.warning('That channel isn\'t in this server.').toJSON()] }); return; }
        if (!REVIEW_CHANNEL_TYPES.has(modCh.type)) { await message.reply({ embeds: [Embed.warning('The review channel needs to be a text or announcement channel.').toJSON()] }); return; }
        setConfessionConfig(guildId, { mod_channel_id: chId });
        await message.reply({ embeds: [Embed.success('Moderation Channel Set').setDescription(`Pending confessions will be sent to <#${chId}>.`).toJSON()] }).catch(() => {});
        break;
      }

      // ── tag [name|id|off] ───────────────────────────────
      // A forum that requires a tag refuses posts without one.
      case 'tag': {
        const info = await confessionForumInfo(client, guildId);
        if (!info.isForum) { await message.reply({ embeds: [Embed.warning(`The confession channel isn't a forum, so there's no tag to pick. Set a forum with \`${PREFIX}confess setup #forum\`.`).toJSON()] }).catch(() => {}); return; }
        const want = rest[0];
        const list = info.tags.length ? info.tags.map(t => `\`${t.name}\``).join(', ') : 'none yet (add some in the forum\'s settings)';
        if (!want) {
          const cur = info.tags.find(t => t.id === info.tagId);
          await message.reply({ embeds: [Embed.info(`**Tag on each confession:** ${cur ? `\`${cur.name}\`` : 'none'}\n**Forum tags:** ${list}\n\nSet: \`${PREFIX}confess tag <name>\` (leave out spaces) · clear: \`${PREFIX}confess tag off\``, '💜  Confession tag').toJSON()] }).catch(() => {});
          return;
        }
        if (want.toLowerCase() === 'off') {
          setConfessionConfig(guildId, { forum_tag_id: null });
          await message.reply({ embeds: [Embed.success('Confession posts no longer get a tag. If the forum requires one, posting will fail until you pick one.').toJSON()] }).catch(() => {});
          return;
        }
        const squash = t => t.toLowerCase().replace(/\s+/g, '');
        const tag = info.tags.find(t => t.id === want || squash(t.name) === squash(want));
        if (!tag) { await message.reply({ embeds: [Embed.warning(`This forum has no tag called \`${want}\`. Its tags: ${list}.`).toJSON()] }).catch(() => {}); return; }
        setConfessionConfig(guildId, { forum_tag_id: tag.id });
        await message.reply({ embeds: [Embed.success(`New confession posts get the \`${tag.name}\` tag.`).toJSON()] }).catch(() => {});
        break;
      }

      case 'replies': {
        const on = rest[0]?.toLowerCase() !== 'off';
        setConfessionConfig(guildId, { allow_replies: on ? 1 : 0 });
        await message.reply({ embeds: [Embed.success(`Replies ${on ? 'Enabled' : 'Disabled'}`).toJSON()] }).catch(() => {});
        break;
      }

      case 'approve':
      case 'deny': {
        // Shared with the dashboard's Confessions page (handlers/confessionSystem.js).
        const id = parseInt(rest[0], 10);
        try {
          if (sub.toLowerCase() === 'approve') {
            await approveConfession(client, guildId, id);
            await message.reply({ embeds: [Embed.success(`Confession #${id} Approved`).setDescription('Posted to the confession channel.').toJSON()] }).catch(() => {});
          } else {
            denyConfession(guildId, id);
            await message.reply({ embeds: [Embed.success(`Confession #${id} Denied`).setDescription('Confession removed. The user was not notified.').toJSON()] }).catch(() => {});
          }
        } catch (err) {
          if (!(err instanceof ConfessionError)) throw err;
          await message.reply({ embeds: [Embed.warning('Not Done').setDescription(err.message).toJSON()] }).catch(() => {});
        }
        break;
      }

      case 'pending': {
        const list = getPendingConfessions(guildId);
        if (!list.length) { await message.reply({ embeds: [Embed.info('No Pending Confessions').toJSON()] }); return; }
        const lines = list.map(c => `**#${c.id}**${c.author_visible ? ` from <@${c.author_id}>` : ''}: ${c.content.slice(0, 80)}… <t:${Math.floor(c.submitted_at / 1000)}:R>`);
        await message.reply({ embeds: [new EmbedBuilder().setTitle(`📋 Pending Confessions (${list.length})`).setColor(0xfbbf24).setDescription(lines.join('\n')).toJSON()] }).catch(() => {});
        break;
      }

      case 'blacklist': {
        const action = rest[0]?.toLowerCase();
        const userId = rest[1]?.replace(/[<@!>]/g, '');
        if (!userId) { await message.reply({ embeds: [Embed.warning('Missing User').toJSON()] }); return; }
        if (action === 'add') {
          blacklistConfessionUser(guildId, userId);
          await message.reply({ embeds: [Embed.success('Blacklisted').setDescription(`<@${userId}> can no longer submit confessions.`).toJSON()] }).catch(() => {});
        } else if (action === 'remove') {
          unblacklistConfessionUser(guildId, userId);
          await message.reply({ embeds: [Embed.success('Removed from Blacklist').toJSON()] }).catch(() => {});
        } else {
          await message.reply({ embeds: [Embed.warning('Usage').setDescription(`\`${PREFIX}confess blacklist add|remove @user\``).toJSON()] }).catch(() => {});
        }
        break;
      }

      case 'reveal': {
        if (!await resolveAccess(client, guildId, message.author.id, 'confess', 'SERVER_OWNER')) {
          await message.reply({ embeds: [Embed.denied('Server Owner or higher').setDescription('Revealing confession authors requires Server Owner.').toJSON()] }).catch(() => {});
          return;
        }
        const id     = parseInt(rest[0], 10);
        const userId = id ? revealConfessionAuthor(guildId, id) : null;
        if (!userId) { await message.reply({ embeds: [Embed.warning('Not Found').toJSON()] }); return; }
        await message.reply({
          embeds: [new EmbedBuilder()
            .setTitle(`🔍  Confession #${id}: Author Revealed`)
            .setDescription(`Author: <@${userId}> \`${userId}\`\n\n-# This reveal has been logged.`)
            .setColor(0xf87171)
            .toJSON()],
        });
        // Log the reveal
        console.warn(`[CONFESS REVEAL] Confession #${id} revealed by ${message.author.id} (${message.author.username}), author: ${userId}`);
        break;
      }

      case 'status': // explicit alias, falls through to default embed
      default: {
        const enabled = cfg.enabled ? '✅ Enabled' : '❌ Disabled';
        await message.reply({
          embeds: [new EmbedBuilder()
            .setTitle('💜  Confession System: Status')
            .setColor(CONFESSION_COLOR)
            .addFields(
              { name: 'Status',        value: enabled,                                                                   inline: true  },
              { name: 'Channel',       value: cfg.channel_id ? `<#${cfg.channel_id}>` : 'Not set',                      inline: true  },
              { name: 'Moderation',    value: cfg.moderation ? '✅ On (approval required)' : '❌ Off (instant)',         inline: true  },
              { name: 'Replies',       value: cfg.allow_replies ? '✅ Enabled' : '❌ Disabled',                          inline: true  },
              { name: 'In the server', value: cfg.allow_in_server ? '✅ Allowed' : '❌ DM only',                         inline: true  },
              { name: 'Reviewers see author', value: cfg.show_author ? '✅ Yes' : '❌ No',                               inline: true  },
              { name: '📖 User Guide', value:
                (cfg.allow_in_server ? `In the server:\n\`${PREFIX}confess <message>\`\n\`${PREFIX}confess reply <#> <reply>\`\n` : '') +
                `Members DM the bot:\n` +
                `\`confess ${guildId} <message>\`\n` +
                `\`confessreply ${guildId} <#> <reply>\``,
                inline: false },
            )
            .toJSON()],
        });
      }
    }
  },
};