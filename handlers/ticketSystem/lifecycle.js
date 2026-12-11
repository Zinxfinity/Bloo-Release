// ─── Ticket lifecycle, open / close / reopen ──────────────────────────────────

import db from '../../db.js';
import logger from '../../utils/logger.js';
import { EmbedBuilder } from '@fluxerjs/core';
import { COLORS } from '../../config/embeds.js';
import { getPrefix } from '../guildSettings.js';
import { stmts } from './schema.js';
import { getTicketConfig, normalizeKeyword, getOptionByEmoji, getTicketOptions } from './config.js';
import { buildTicketOverwrites, lockTicketChannel } from './permissions.js';
import { syncTicketNotice, clearConfirmedDeadTargets } from './setupIssues.js';

// ─── Creating the channel ─────────────────────────────────────────────────────
const SNOWFLAKE = /^\d{15,25}$/;

function categoryUsable(client, guild, id) {
  if (!SNOWFLAKE.test(String(id))) return false;
  if (!(guild?.channels?.size > 0)) return true; // not loaded yet, let Fluxer decide
  return client.channels?.get?.(id)?.type === 4;
}

function roleUsable(guild, id) {
  if (!SNOWFLAKE.test(String(id))) return false;
  return !(guild?.roles?.size > 0) || guild.roles.has(id);
}

// The category a ticket belongs in: its type's, then the panel's, then none.
function usableCategory(client, guild, option, config) {
  for (const id of [option?.category_id, config?.category_id]) {
    if (id && categoryUsable(client, guild, id)) return id;
  }
  return null;
}

// Fluxer answers "Invalid form body" for a role or category that was deleted
// or never was an ID, and every ticket in that server then fails. The gateway
// knows the server's roles and channels, so a dead one on the ticket type falls
// back to the panel's, and only goes without if that's dead too. The log says
// what to fix, and syncTicketNotice tells the owner.
function dropMissingTargets(client, guild, guildId, caseId, body, config) {
  body.permission_overwrites = body.permission_overwrites.flatMap((o) => {
    if (Number(o.type) !== 0 || o.id === guildId || roleUsable(guild, o.id)) return [o];
    const fallback = config?.support_role_id;
    const usable = fallback && fallback !== o.id && roleUsable(guild, fallback);
    logger.warn(`[TICKET] ${caseId} in ${guildId}: support role ${o.id} doesn't exist, ${usable ? `using the panel's role ${fallback}` : 'opening without a support role'}. Set a new one with b!ticket or the dashboard.`);
    return usable ? [{ ...o, id: fallback }] : [];
  });
  if (body.parent_id && !categoryUsable(client, guild, body.parent_id)) {
    const fallback = config?.category_id;
    const usable = fallback && fallback !== body.parent_id && categoryUsable(client, guild, fallback);
    logger.warn(`[TICKET] ${caseId} in ${guildId}: category ${body.parent_id} doesn't exist, ${usable ? `using the panel's category ${fallback}` : 'opening outside any category'}. Set a new one with b!ticket or the dashboard.`);
    if (usable) body.parent_id = fallback;
    else delete body.parent_id;
  }
}

// What Fluxer objected to, for the log. err.message alone is just "Invalid
// form body", which doesn't say which server or field.
function apiErrorDetail(err) {
  const detail = err?.errors ?? err?.rawBody?.errors;
  return detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : '';
}

async function createTicketChannel(client, guild, guildId, caseId, body, config) {
  const before = JSON.stringify([body.parent_id, body.permission_overwrites]);
  dropMissingTargets(client, guild, guildId, caseId, body, config);
  // Something looked deleted: have Fluxer confirm it and clear it for good, so
  // the next ticket doesn't trip over it again. Never holds up this ticket.
  const tidy = () => clearConfirmedDeadTargets(client, guildId).catch(err => logger.warn(`[TICKET] Tidying ${guildId} failed: ${err.message}`));
  if (JSON.stringify([body.parent_id, body.permission_overwrites]) !== before) tidy();
  // Tells the owner about anything dead, or clears the notice once it's fixed.
  // Never holds up or fails the ticket.
  syncTicketNotice(client, guild, guildId).catch(err => logger.warn(`[TICKET] Notice for ${guildId} failed: ${err.message}`));
  try {
    return await client.rest.post(`/guilds/${guildId}/channels`, { body });
  } catch (err) {
    // A full category names parent_id here. Try the panel's category, then
    // open the ticket outside any category rather than not at all.
    if (body.parent_id && /parent_id/.test(apiErrorDetail(err))) {
      logger.warn(`[TICKET] ${caseId} in ${guildId}: category ${body.parent_id} refused the channel.${apiErrorDetail(err)}`);
      tidy(); // a deleted category is cleared; a full one is left alone (Fluxer says it exists)
      const { parent_id: refused, ...rest } = body;
      const fallback = config?.category_id;
      if (fallback && fallback !== refused && categoryUsable(client, guild, fallback)) {
        try {
          return await client.rest.post(`/guilds/${guildId}/channels`, { body: { ...rest, parent_id: fallback } });
        } catch (second) {
          if (!/parent_id/.test(apiErrorDetail(second))) throw second;
        }
      }
      return client.rest.post(`/guilds/${guildId}/channels`, { body: rest });
    }
    throw err;
  }
}

// ─── Case ID generation ───────────────────────────────────────────────────────
// case_id format: Ticket-{Category}-{seq4}, where Category comes from the
// option's admin-chosen keyword (e.g. "bug"), falling back to its label for
// options that never got one. case_id is globally UNIQUE (see schema.js), so
// the sequence is the max across ALL guilds sharing this category, not just
// the current one, to avoid collisions between e.g. two different guilds'
// first "General" ticket, or two guilds both using the "bug" keyword.
function generateCaseId({ label, keyword } = {}) {
  const slug     = normalizeKeyword(keyword, label);
  const category = slug.charAt(0).toUpperCase() + slug.slice(1);
  const prefix   = `Ticket-${category}-`;
  let maxSeq = 0;
  for (const { case_id } of stmts.getAllCaseIds.all()) {
    if (!case_id?.startsWith(prefix)) continue;
    const tail = parseInt(case_id.slice(prefix.length), 10);
    if (Number.isFinite(tail) && tail > maxSeq) maxSeq = tail;
  }
  const seq = String(maxSeq + 1).padStart(4, '0');
  return { caseId: `${prefix}${seq}`, slug };
}

// ─── Short ID lookup ──────────────────────────────────────────────────────────
function findTicketByShortId(guildId, shortId) {
  // shortId may be e.g. 'support-0003' (without guild prefix)
  if (!shortId) return null;
  return stmts.findByShortId.get(guildId, shortId, String(shortId).replace(/[%_]/g, '')) ?? null;
}

// Used by ticketfix.js's `orphan` repair to attach a DB record to an existing
// channel that was created but lost its DB row (e.g. via crash mid-openTicket).
// Does NOT create the channel, caller has already verified it exists.
export function registerExistingTicket({ guildId, channelId, userId, username, optionLabel, optionEmoji }) {
  const { caseId } = generateCaseId({ label: optionLabel });
  stmts.insertCase.run(
    guildId,
    caseId,
    userId,
    username ?? userId,
    channelId,
    optionLabel ?? 'Support',
    optionEmoji ?? null
  );
  return { caseId };
}

// ─── openTicket ───────────────────────────────────────────────────────────────
// `openedFor` is set when staff open a ticket for a member (b!ticket open,
// the dashboard): { byId, byName, reason }. The ticket is still the member's,
// the same as if they'd opened it from the panel, so the one-per-type limit,
// close permissions and transcripts all treat them as the opener. Staff
// choosing to open one overrides the ticket blacklist and a switched-off
// ticket type, both of which only stop members opening their own.
export const OPEN_REASON_MAX = 500;
export async function openTicket(client, guildId, userId, username, option, openedFor = null) {
  if (!openedFor && stmts.isBlacklisted.get(guildId, userId)) {
    return { ok: false, reason: 'blacklisted' };
  }
  const reason = openedFor ? String(openedFor.reason ?? '').trim().slice(0, OPEN_REASON_MAX) : null;
  if (openedFor && !reason) return { ok: false, reason: 'no-reason' };

  const config = getTicketConfig(guildId);
  if (!config) return { ok: false, reason: 'no-config' };

  // One active ticket per category (option_label), not per user overall, so
  // a user can hold e.g. one open Support ticket and one open Billing ticket
  // at the same time, but not two Support tickets. This is the primary
  // guard, always effective regardless of whether the partial unique index
  // below could be created on this install.
  // With b!ticket limit one, any open ticket blocks a new one. Nothing is
  // awaited between this check and claimCase below, and only the bot opens
  // tickets, so two quick reactions can't both get past it.
  const optionLabel = option?.label ?? null;
  const existingOpen = config.one_ticket_total
    ? stmts.getActiveByUser.get(guildId, userId)
    : stmts.getOpenByUserOption.get(guildId, userId, optionLabel)
      ?? stmts.getCreatingByUserOption.get(guildId, userId, optionLabel);
  if (existingOpen) {
    return { ok: false, reason: 'already-open', existing: existingOpen };
  }

  const { caseId, slug } = generateCaseId(option ?? {});

  // Atomic second guard: idx_ticket_one_active_per_user_category (schema.js)
  // makes this insert itself race-free against two near-simultaneous open
  // attempts (same category) both passing the check above before either
  // claim lands. If that index couldn't be created on this install, this is
  // just a plain insert, the explicit check above still covers the normal
  // case.
  try {
    stmts.claimCase.run(guildId, caseId, userId, username, optionLabel, option?.emoji ?? null);
  } catch (err) {
    if (/UNIQUE constraint failed/.test(err.message ?? '')) {
      const existing = stmts.getOpenByUserOption.get(guildId, userId, optionLabel)
                     ?? stmts.getCreatingByUserOption.get(guildId, userId, optionLabel);
      return { ok: false, reason: 'already-open', existing };
    }
    throw err;
  }
  if (openedFor) stmts.setOpenedFor.run(openedFor.byId, openedFor.byName ?? null, reason, guildId, caseId);

  // client.guilds is the collection itself (no .cache), so reading .cache here
  // always missed and every ticket asked Fluxer for the server.
  const guild = client.guilds?.get?.(guildId)
             ?? await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) {
    stmts.failCase.run('Guild not found', caseId);
    return { ok: false, reason: 'no-guild' };
  }

  // Channel name mirrors the case ID's keyword (e.g. "bug"), not the opener's
  // username, so staff can tell what a ticket's about at a glance in the
  // channel list, same word an admin picked via !ticket option keyword.
  // The "ticket-" label itself is optional per-option (buildChannelName),
  // for categories that don't read like a support request, e.g. "partner".
  const channelName = buildChannelName(slug, caseId, option);

  let channel;
  try {
    const body = {
      name:   channelName,
      type:   0,
      // caseId already reads as "Ticket-Report-0009" on its own, no extra
      // "Ticket " label needed in front of it.
      topic:  openedFor
        ? `${caseId}, opened by ${openedFor.byName ?? 'staff'} for ${username}`
        : `${caseId}, opened by ${username}`,
      permission_overwrites: buildTicketOverwrites(guildId, userId, config, option),
    };
    // Per-category channel destination: the option's own category_id
    // (e.g. "Partners" tickets landing in a different channel group than
    // "Support" ones), falling back to the guild-wide default.
    const parentId = option?.category_id ?? config.category_id;
    if (parentId) body.parent_id = parentId;

    channel = await createTicketChannel(client, guild, guildId, caseId, body, config);
  } catch (err) {
    logger.warn(`[TICKET] Failed to create channel for ${caseId} in ${guildId}: ${err.message}${apiErrorDetail(err)}`);
    // Releases the claim from above (status -> 'failed', no longer matches
    // the partial index's WHERE clause), so this user isn't locked out of
    // opening a real ticket by a claim that never got a channel.
    stmts.failCase.run(err.message?.slice(0, 300) ?? 'channel-create-failed', caseId);
    return { ok: false, reason: 'channel-create-failed' };
  }

  stmts.activateCase.run(channel.id, guildId, caseId);

  // Send opening embed
  const closeEmoji = config.close_emoji || '❌';
  try {
    const pfx = getPrefix(guildId) ?? 'b!';
    // Same support-role fallback as buildTicketOverwrites(): the option's
    // own role if it has one, else the guild-wide default.
    const roleId = option?.support_role_id ?? config.support_role_id;
    // Custom opening messages document {user} {role} {ticket} {label}
    // placeholders (both the dashboard's Opening Message field and
    // !ticket option message say so), but nothing ever actually substituted
    // them, they rendered as the literal text "{user}" etc. in the embed.
    // The built-in default below doesn't need this, it's already
    // hand-written with the right mention baked in.
    const canClose = (config.opener_can_close ?? 1) !== 0;
    const closeHow = canClose
      ? `React ${closeEmoji} to any message in this ticket to close it, or run \`${pfx}close\`.`
      // Opener can't close (b!ticket openerclose off): don't tell them how.
      : `Staff will close this ticket once it's sorted.`;
    // Staff opened it for them: the type's own opening message is written
    // for someone who asked for help, so say who opened it and why instead.
    const openingMsg = openedFor
      ? `Hello <@${userId}>, staff opened this ticket for you.\n${closeHow}`
      : option?.opening_message
        ? option.opening_message
            .replace(/\{user\}/g, `<@${userId}>`)
            .replace(/\{role\}/g, roleId ? `<@&${roleId}>` : 'the support team')
            .replace(/\{ticket\}/g, caseId)
            .replace(/\{label\}/g, option?.label ?? 'Ticket')
        : `Hello <@${userId}>, a staff member will be with you shortly.\n${closeHow}`;

    const embed = new EmbedBuilder()
      .setColor(COLORS.SUCCESS)
      .setTitle(`${option?.label ?? 'Ticket'} #${caseId.slice(-4)}`)
      .setDescription(openingMsg)
      .setTimestamp();
    if (openedFor) {
      embed.addFields(
        { name: 'Opened by', value: openedFor.byId ? `<@${openedFor.byId}>` : (openedFor.byName ?? 'Staff'), inline: true },
        { name: 'Reason', value: reason, inline: false },
      );
    }

    const raw = embed.toJSON();
    if (config.icon_url)   raw.thumbnail = { url: config.icon_url };
    if (config.banner_url) raw.image     = { url: config.banner_url };

    // Real mentions outside the embed, so this actually pings the opener and
    // support team instead of just showing their names inside embed text
    // (embed mentions don't notify anyone).
    const pingLine = `<@${userId}>${roleId ? ` <@&${roleId}>` : ''}`;

    const opening = await client.rest.post(`/channels/${channel.id}/messages`, { body: { content: pingLine, embeds: [raw] } });

    // Pre-react with the close emoji so there's actually something visible
    // to click, matching how postTicketPanel() pre-adds a reaction per
    // option, handleCloseReaction() itself works on any message in the
    // channel, but nothing was ever putting the emoji on screen for anyone
    // to react to it in the first place.
    if (opening?.id) {
      try {
        const emojiPath = closeEmoji.includes(':') ? encodeURIComponent(closeEmoji) : closeEmoji;
        await client.rest.put(`/channels/${channel.id}/messages/${opening.id}/reactions/${emojiPath}/@me`);
      } catch { /* non-fatal, e.g. missing Add Reactions permission */ }
    }
  } catch { /* opening message failure is non-fatal */ }

  return { ok: true, caseId, channelId: channel.id };
}

// Slug this ticket's case ID currently reads as, e.g. "Ticket-Partner-0001"
// -> "partner". Shared by the rename-detection path and the manual !ticket
// type command, both need to know the current category to tell whether a
// requested change is actually a change.
function getCategorySlugFromCaseId(caseId) {
  const match = String(caseId ?? '').match(/^Ticket-([A-Za-z0-9]+)-\d+$/);
  return match ? match[1].toLowerCase() : null;
}

// Channel name for a given slug/case, honoring the option's own no_prefix
// setting (e.g. "partner-0001" instead of "ticket-partner-0001" for a
// category that opted out of the generic "ticket-" label, typically because
// it's used for something that doesn't read like a support request).
// A ticket with a title uses it in place of the number: ticket-partner-0032
// becomes ticket-partner-coolbot (partner-coolbot with no_prefix). The case
// ID keeps its number either way.
function buildChannelName(slug, caseId, option, title = null) {
  const tail = titleSlug(title) || caseId.slice(-4);
  return (option?.no_prefix ? `${slug}-${tail}` : `ticket-${slug}-${tail}`).slice(0, 100);
}

// ─── Ticket titles ────────────────────────────────────────────────────────────
// Staff can give one ticket a title, e.g. the bot or server a partner ticket
// is about. Stored on the case, shown on the dashboard and transcript, and
// used in the channel name in place of the number.
export const TITLE_MAX = 60;
export function cleanTitle(title) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  return t || null;
}
// The title as it goes into a channel name: lower case, letters and numbers
// joined by single hyphens ("CoolBot / Server" -> "coolbot-server").
export function titleSlug(title) {
  return String(title ?? '').toLowerCase().normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}
const optionForTicket = (guildId, ticket) => getTicketOptions(guildId).find(o => o.label === ticket.option_label) ?? null;
const ticketTopic = (caseId, title, username) => `${caseId}${title ? ` · ${title}` : ''}, opened by ${username}`;

// The channel name a ticket's record says it should have.
export function expectedChannelName(guildId, ticket) {
  return buildChannelName(getCategorySlugFromCaseId(ticket.case_id), ticket.case_id, optionForTicket(guildId, ticket), ticket.title);
}

// Renames an open ticket's channel (and topic) to match its record. A failure
// marks the ticket rename_pending, so titleSync.js tries again later.
export async function renameTicketChannel(client, guildId, ticket) {
  try {
    await client.rest.patch(`/channels/${ticket.channel_id}`, {
      body: { name: expectedChannelName(guildId, ticket), topic: ticketTopic(ticket.case_id, ticket.title, ticket.username) },
    });
    stmts.setRenamePending.run(0, guildId, ticket.case_id);
    return { ok: true };
  } catch (err) {
    stmts.setRenamePending.run(1, guildId, ticket.case_id);
    logger.warn(`[TICKET] Couldn't rename the channel for ${ticket.case_id}, will retry:`, err.message);
    return { ok: false, error: err.message };
  }
}

// Sets (or, with an empty title, clears) a ticket's title. An open ticket's
// channel is renamed to match; a closed one only has its record changed.
// `rename: false` is for a title that came from staff renaming the channel
// themselves, which is already named.
export async function setTicketTitle(client, guildId, ticket, title, { rename = true } = {}) {
  const clean = cleanTitle(title);
  if ((ticket.title ?? null) === clean) return { ok: true, changed: false, title: clean };
  stmts.setCaseTitle.run(clean, guildId, ticket.case_id);
  if (rename && ticket.status === 'open' && ticket.channel_id) {
    const res = await renameTicketChannel(client, guildId, { ...ticket, title: clean });
    if (!res.ok) return { ok: true, changed: true, title: clean, renameFailed: true };
  }
  logger.info(`[TICKET] ${ticket.case_id} in ${guildId} titled ${clean ? `"${clean}"` : '(cleared)'}`);
  return { ok: true, changed: true, title: clean };
}

// ─── recategorizeTicket ───────────────────────────────────────────────────────
// Moves an open ticket to a different, already-configured category: fresh
// case ID under the new category, transcript carried over, role/channel
// routing re-applied, channel renamed to match, and an in-channel notice
// posted (and captured into the transcript, bot messages don't reach
// captureMessage via the normal message path). Shared by handleTicketRename
// (auto-detected via a staff channel rename) and the explicit `!ticket type`
// command (chosen directly, no rename required).
// A closed ticket (from the dashboard or `b!ticket type <case id>`) only has
// its record changed: there's no channel to move, and the one-of-each-type
// rule is about open tickets.
export async function recategorizeTicket(client, guildId, ticket, matchedOption) {
  const oldCaseId = ticket.case_id;
  const recordOnly = ticket.status !== 'open' || !ticket.channel_id;

  // A member can only have one open ticket of each type, and the database
  // index enforces that, so moving this ticket into a type they already have
  // open would throw. Refuse it with the ticket that's in the way instead.
  const existing = recordOnly ? null : (stmts.getOpenByUserOption.get(guildId, ticket.user_id, matchedOption.label)
                ?? stmts.getCreatingByUserOption.get(guildId, ticket.user_id, matchedOption.label));
  if (existing && existing.case_id !== oldCaseId) {
    return { ok: false, reason: 'already-has-type', existing };
  }

  const { caseId: newCaseId, slug } = generateCaseId({ label: matchedOption.label, keyword: matchedOption.keyword });

  stmts.recategorizeCase.run(newCaseId, matchedOption.label, matchedOption.emoji, guildId, oldCaseId);

  const transcriptMod = await import('../ticketTranscript.js').catch(() => ({}));

  // Carry the already-captured transcript over to the new case ID too,
  // otherwise every message sent before this rename silently drops out of
  // the transcript the moment the ticket's identity moves to newCaseId
  // (handlers/ticketTranscript.js's own table is keyed by case_id, and
  // ticket_cases no longer has a row under oldCaseId after the update above).
  try {
    transcriptMod.reassignTranscript?.(oldCaseId, newCaseId);
  } catch (err) {
    logger.warn(`[TICKET] Could not carry transcript from ${oldCaseId} to ${newCaseId}:`, err.message);
  }

  if (recordOnly) {
    logger.info(`[TICKET] Recategorised closed ${oldCaseId} -> ${newCaseId} in ${guildId} (record only)`);
    return { ok: true, oldCaseId, newCaseId, recordOnly: true };
  }

  // Re-apply the new option's routing (role visibility + channel category),
  // same as a freshly opened ticket under this option would get.
  const config = getTicketConfig(guildId);
  try {
    await client.rest.patch(`/channels/${ticket.channel_id}`, {
      body: {
        name: buildChannelName(slug, newCaseId, matchedOption, ticket.title),
        parent_id: usableCategory(client, client.guilds?.get?.(guildId), matchedOption, config),
        permission_overwrites: buildTicketOverwrites(guildId, ticket.user_id, config, matchedOption),
      },
    });
    stmts.setRenamePending.run(0, guildId, newCaseId);
  } catch (err) {
    // The record has moved; titleSync.js brings the channel's name in line
    // later instead of reading the old name back as a staff rename.
    stmts.setRenamePending.run(1, guildId, newCaseId);
    logger.warn(`[TICKET] Recategorised ${oldCaseId} -> ${newCaseId} but channel update failed:`, err.message);
  }

  // In Bloo's own voice, not a bare system log line, this is user-facing.
  try {
    const notice = new EmbedBuilder()
      .setColor(COLORS.INFO)
      .setTitle('🫧 Bloo System Notice')
      .setDescription(
        `This ticket has been recategorized to **${matchedOption.label}**.\n\n` +
        `Case \`${newCaseId}\` (previously \`${oldCaseId}\`), routing has been updated to match.`
      )
      .setTimestamp();
    const rawNotice = notice.toJSON();
    const sent = await client.rest.post(`/channels/${ticket.channel_id}/messages`, { body: { embeds: [rawNotice] } });

    // Bot messages never reach captureMessage via the normal messageCreate
    // path (events/guild/messageCreate.js bails out for bot authors before
    // it's ever called), so without this Bloo's own recategorisation notice
    // would be the one message missing from an otherwise-continuous
    // transcript, right at the exact point a reader would want it most.
    if (sent?.id && transcriptMod.captureMessage) {
      transcriptMod.captureMessage({
        channelId: ticket.channel_id,
        id: sent.id,
        author: { id: client.user?.id ?? 'bloo', username: client.user?.username ?? 'Bloo', bot: true },
        content: '',
        embeds: [rawNotice],
        attachments: [],
      });
    }
  } catch { /* non-fatal */ }

  logger.info(`[TICKET] Recategorised ${oldCaseId} -> ${newCaseId} in ${guildId}`);
  return { ok: true, oldCaseId, newCaseId };
}

// ─── handleTicketRename ───────────────────────────────────────────────────────
// Called from events/guild/channelUpdate.js when a ticket channel's name
// changes. If the new name matches a DIFFERENT option's keyword than the
// ticket's current category (e.g. renamed from ticket-partner-0001 to
// ticket-support-something), recategorizes it via recategorizeTicket(). A
// rename that doesn't match any known option's keyword, or matches the
// ticket's current category unchanged, is left alone, this only acts on an
// unambiguous category change. The "ticket-" label is optional here too, an
// option with no_prefix set (see buildChannelName) is renamed without it,
// e.g. straight to "partner-0001".
//
// Titles (2026-11-15): staff often rename an accepted partner ticket by hand,
// partner-0032 -> partner-coolbot. A name that keeps the ticket's type but
// ends in something other than its number becomes the ticket's title, so the
// dashboard and transcript stay in step. Renaming it back to the number
// clears the title. Bloo's own renames (from setTicketTitle) arrive here too
// and change nothing, because the title already matches.
export async function handleTicketRename(client, guildId, channelId, newName) {
  const ticket = stmts.getCaseByChannel.get(channelId);
  if (!ticket || ticket.guild_id !== guildId || ticket.status !== 'open') return { ok: false, reason: 'not-open-ticket' };

  const nameMatch = String(newName ?? '').match(/^(?:ticket-)?([a-z0-9]+)-(.+)$/iu);
  if (!nameMatch) return { ok: false, reason: 'name-not-recognised' };
  const newSlug = nameMatch[1].toLowerCase();
  const tail = nameMatch[2].toLowerCase();
  const isNumber = /^\d+$/.test(tail);

  const currentSlug = getCategorySlugFromCaseId(ticket.case_id);
  const options = getTicketOptions(guildId);
  const matchedOption = newSlug === currentSlug ? null : options.find(o => normalizeKeyword(o.keyword, o.label) === newSlug);
  if (newSlug !== currentSlug && !matchedOption) return { ok: false, reason: 'unknown-category' };

  // The title: back to the number clears it, anything else sets it (kept as
  // typed on the dashboard when it already matches the new name).
  const wantTitle = isNumber ? null : (titleSlug(ticket.title) === tail ? ticket.title : tail.replace(/-+/g, ' '));
  const titleChanged = (ticket.title ?? null) !== wantTitle;
  if (titleChanged) {
    await setTicketTitle(client, guildId, ticket, wantTitle, { rename: false });
    ticket.title = wantTitle;
  }
  if (!matchedOption) return { ok: true, reason: 'title', title: wantTitle, changed: titleChanged };

  const result = await recategorizeTicket(client, guildId, ticket, matchedOption);
  // Staff renamed the channel, so say in the ticket why its type didn't follow.
  if (result.reason === 'already-has-type') {
    const where = result.existing?.channel_id ? ` (<#${result.existing.channel_id}>)` : '';
    await client.rest.post(`/channels/${channelId}/messages`, { body: { embeds: [new EmbedBuilder()
      .setColor(COLORS.WARNING ?? COLORS.INFO)
      .setTitle('🫧 Bloo System Notice')
      .setDescription(`This ticket is still a **${ticket.option_label ?? 'ticket'}** ticket. The member already has an open ${matchedOption.label} ticket${where}, and they can only have one of each type. Close that one first, then move this one.`)
      .toJSON()] } }).catch(() => {});
  }
  return result;
}

// ─── closeTicket ─────────────────────────────────────────────────────────────
// deleteChannel: false lets closeTicketWithNotice close the DB record without
// also deleting the channel out from under its own delayed-notice flow.
// tag: a close tag's name (closeTags.js), saved on the ticket.
export async function closeTicket(client, guildId, caseId, closedBy, reason, { deleteChannel = true, tag = null } = {}) {
  const ticket = stmts.getCase.get(guildId, caseId)
              ?? findTicketByShortId(guildId, caseId);

  if (!ticket) return { ok: false, reason: 'not-found' };
  if (ticket.status === 'closed') return { ok: false, reason: 'already-closed' };

  // Flush transcript to DB before closing so messages survive channel deletion
  const { flushTranscript } = await import('../ticketTranscript.js').catch(() => ({}));
  const msgCount = flushTranscript ? flushTranscript(ticket.case_id) : 0;

  // Conditional update: two near-simultaneous closes (e.g. two close
  // reactions) both pass the status check above across the await; only the
  // first write wins, the second reports already-closed.
  if (stmts.closeCase.run(closedBy, reason ?? null, tag ?? null, guildId, ticket.case_id).changes === 0) {
    return { ok: false, reason: 'already-closed' };
  }

  if (deleteChannel && ticket.channel_id) {
    try {
      await client.rest.delete(`/channels/${ticket.channel_id}`);
    } catch { /* channel may already be gone */ }
  }

  return { ok: true, ticket, msgCount };
}

// Shared close orchestration used by both `!close` and `!ticket close`: closes
// the DB record, posts a closing embed, and schedules channel deletion after
// `delayMs` (or the guild's configured close_delay_seconds if the caller
// doesn't pass one explicitly) so the participants can see the closing
// message first.
export async function closeTicketWithNotice(client, guildId, ticket, closedBy, reason, { delayMs, tag = null } = {}) {
  const cfg = getTicketConfig(guildId);
  const channelId = ticket.channel_id;
  const effectiveDelayMs = delayMs ?? (cfg?.close_delay_seconds ?? 10) * 1000;

  const closed = await closeTicket(client, guildId, ticket.case_id, closedBy.id, reason, { deleteChannel: false, tag });
  // Someone else closed it first: don't send a second notice/transcript DM.
  if (!closed.ok) return closed;

  // Re-fetch after closing: the `ticket` parameter is a snapshot the caller
  // fetched before this function ran, closeTicket() above just flipped its
  // status/closed_at/closed_by/close_reason in the DB, using the stale
  // object would generate a transcript that still says "Open".
  const closedTicket = stmts.getCase.get(guildId, ticket.case_id) ?? ticket;

  // DM the ticket opener a full transcript file for their records. Best-effort
  //, the user may have DMs closed to the bot, which isn't fatal to closing.
  // Uses the presigned attachment-upload flow (uploadAttachmentsForSend),
  // not the classic inline `files` option, the latter comes back
  // INVALID_FORM_BODY from this Fluxer API regardless of payload shape,
  // confirmed against both DMs and guild channels. The presigned flow
  // (POST /channels/:id/attachments for an upload plan, PUT the bytes,
  // then reference the result via `uploadedAttachments`) is what this API
  // actually accepts.
  try {
    const { generateFluxerTranscript } = await import('../ticketTranscript.js').catch(() => ({}));
    const user = await client.users.fetch(closedTicket.user_id).catch(() => null);
    const dm   = await user?.createDM?.().catch(() => null);
    if (generateFluxerTranscript && dm) {
      const html = await generateFluxerTranscript(client, guildId, closedTicket);
      const filename = `transcript-${closedTicket.case_id}.html`;
      const uploaded = await dm.uploadAttachmentsForSend([
        { id: 0, filename, data: Buffer.from(html, 'utf-8'), contentType: 'text/html' },
      ]);

      const transcriptEmbed = new EmbedBuilder()
        .setColor(COLORS.INFO)
        .setTitle('📄  Ticket Transcript')
        .setDescription(`Your ticket \`${ticket.case_id}\` has been closed. A full transcript is attached for your records.`)
        .addFields(
          ...(tag ? [{ name: '🏷️  Closed as', value: tag, inline: true }] : []),
          { name: '📋  Reason', value: reason, inline: false },
        )
        .setTimestamp();

      await dm.send({ embeds: [transcriptEmbed.toJSON()], uploadedAttachments: uploaded });
    }
  } catch (err) {
    logger.warn(`[TICKET] Could not DM transcript for ${ticket.case_id}:`, err.message);
  }

  // Lock the opener out of sending further messages before posting the
  // closing notice, so the countdown embed reads as final.
  await lockTicketChannel(client, channelId, ticket.user_id);

  const now = Math.floor(Date.now() / 1000);
  const embed = new EmbedBuilder()
    .setTitle('🔒  Ticket Closed')
    .setColor(0xED4245)
    .setDescription(`This ticket has been closed. The channel will be deleted in **${Math.round(effectiveDelayMs / 1000)} seconds**.`)
    .addFields(
      { name: '🆔  Case ID',   value: `\`${ticket.case_id}\``, inline: true  },
      { name: '👤  Opened By', value: ticket.username,          inline: true  },
      { name: '🔒  Closed By', value: closedBy.username,        inline: true  },
      ...(tag ? [{ name: '🏷️  Closed as', value: tag, inline: true }] : []),
      { name: '📋  Reason',    value: reason,                   inline: false },
      { name: '🕐  When',      value: `<t:${now}:R>`,          inline: true  },
    )
    .setTimestamp();

  const raw = embed.toJSON();
  if (cfg?.icon_url)   raw.thumbnail = { url: cfg.icon_url };
  if (cfg?.banner_url) raw.image     = { url: cfg.banner_url };

  await client.rest.post(`/channels/${channelId}/messages`, { body: { embeds: [raw] } }).catch(() => {});

  // Persisted alongside the in-memory setTimeout below, not instead of it:
  // the timeout handles the common case (bot stays up) with no polling
  // delay, this column is the fallback deletionPoller.js sweeps for when a
  // restart happens to land inside the delay window and the timeout is
  // lost with it. Whichever path actually deletes the channel first clears
  // this, so the other doesn't try to delete an already-gone channel.
  stmts.scheduleDelete.run(now + Math.round(effectiveDelayMs / 1000), ticket.id);

  setTimeout(async () => {
    try {
      await client.rest.delete(`/channels/${channelId}`);
    } catch (err) {
      logger.error(`[TICKET] Could not delete channel ${channelId}:`, err.message);
    } finally {
      stmts.clearDeleteSchedule.run(ticket.id);
    }
  }, effectiveDelayMs);
}

// ─── reopenTicket ─────────────────────────────────────────────────────────────
export async function reopenTicket(client, guildId, caseId, reopenedBy, userId) {
  const ticket = stmts.getCase.get(guildId, caseId)
              ?? findTicketByShortId(guildId, caseId);

  if (!ticket) return { ok: false, reason: 'not-found' };
  if (ticket.status === 'open') return { ok: false, reason: 'already-open' };
  userId ??= ticket.user_id; // the opener gets their channel access back

  const config = getTicketConfig(guildId);
  // Recover the original option (if it still exists) from the closed
  // ticket's stored emoji, so reopening lands back under the same
  // per-category role/channel routing it was opened with, rather than
  // silently falling back to the guild default for every reopen.
  const option = getOptionByEmoji(guildId, ticket.option_emoji);

  let channel;
  try {
    const body = {
      name: `ticket-reopen-${ticket.case_id.slice(-4)}`,
      type: 0,
      permission_overwrites: buildTicketOverwrites(guildId, userId, config, option),
    };
    const parentId = option?.category_id ?? config?.category_id;
    if (parentId) body.parent_id = parentId;
    channel = await createTicketChannel(client, client.guilds?.get?.(guildId), guildId, caseId, body, config);
  } catch (err) {
    logger.warn(`[TICKET] Failed to create reopen channel for ${caseId} in ${guildId}: ${err.message}${apiErrorDetail(err)}`);
    return { ok: false, reason: 'channel-create-failed' };
  }

  stmts.reopenCase.run(channel.id, guildId, ticket.case_id);
  return { ok: true, ticket, channelId: channel.id };
}

export function getTicketByCase(guildId, caseId) {
  return stmts.getCase.get(guildId, caseId) ?? findTicketByShortId(guildId, caseId) ?? null;
}

export function getTicketByChannel(channelId) {
  return stmts.getCaseByChannel.get(channelId) ?? null;
}

export function listOpenTickets(guildId) {
  return stmts.listOpen.all(guildId);
}

export function listTickets(guildId) {
  return stmts.listAll.all(guildId);
}

// Used by ticketfix.js to find a ticket in 'creating' state (mid-open, before
// the channel was finalised).
export function getCreatingTicketByUser(guildId, userId) {
  return stmts.getCreatingByUser.get(guildId, userId) ?? null;
}

export function getOpenTicketByUser(guildId, userId) {
  return stmts.getOpenByUser.get(guildId, userId) ?? null;
}

export function getTicketsByUser(guildId, userId, { limit = 5 } = {}) {
  return stmts.getByUser.all(guildId, userId, limit);
}

// Mark a ticket as failed (closed with a failure reason). Used by ticketfix.js
// to clear broken tickets without going through the normal close flow.
export function failTicket(caseId, reason) {
  stmts.failCase.run(reason ?? 'Marked as failed', caseId);
}
