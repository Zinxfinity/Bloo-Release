// ─── Ticket settings that point at something deleted ──────────────────────────
//
// A ticket type's category or support role takes priority over the panel's, so
// one pointing at something deleted is invisible from the panel settings. Tickets
// still open (lifecycle.js falls back), so nobody would otherwise find out.
//
// The bot checks against its gateway cache and the dashboard against Fluxer, so
// each passes in how to tell whether something still exists.

import db from '../../db.js';
import logger from '../../utils/logger.js';
import { sendServerNotice, clearServerNotice } from '../serverNotices.js';

export const NOTICE_KEY = 'ticket-setup';

const q = {
  config: db.prepare('SELECT category_id, support_role_id FROM ticket_config WHERE guild_id = ?'),
  options: db.prepare('SELECT id, label, category_id, support_role_id FROM ticket_options WHERE guild_id = ?'),
  clearCategory: db.prepare('UPDATE ticket_options SET category_id = NULL WHERE id = ? AND guild_id = ?'),
  clearRole: db.prepare('UPDATE ticket_options SET support_role_id = NULL WHERE id = ? AND guild_id = ?'),
  clearPanelCategory: db.prepare('UPDATE ticket_config SET category_id = NULL WHERE guild_id = ? AND category_id = ?'),
  clearPanelRole: db.prepare('UPDATE ticket_config SET support_role_id = NULL WHERE guild_id = ? AND support_role_id = ?'),
  guildsWithTargets: db.prepare(`SELECT guild_id FROM ticket_config WHERE category_id IS NOT NULL OR support_role_id IS NOT NULL
    UNION SELECT guild_id FROM ticket_options WHERE category_id IS NOT NULL OR support_role_id IS NOT NULL`),
};

// [{ kind: 'category'|'role', where: 'panel'|'option', id, optionId?, label? }]
export function findTicketIssues(guildId, { categoryExists, roleExists }) {
  const issues = [];
  const config = q.config.get(guildId);
  if (config?.category_id && !categoryExists(config.category_id)) issues.push({ kind: 'category', where: 'panel', id: config.category_id });
  if (config?.support_role_id && !roleExists(config.support_role_id)) issues.push({ kind: 'role', where: 'panel', id: config.support_role_id });
  for (const o of q.options.all(guildId)) {
    if (o.category_id && !categoryExists(o.category_id)) issues.push({ kind: 'category', where: 'option', id: o.category_id, optionId: o.id, label: o.label });
    if (o.support_role_id && !roleExists(o.support_role_id)) issues.push({ kind: 'role', where: 'option', id: o.support_role_id, optionId: o.id, label: o.label });
  }
  return issues;
}

// One line each, for a DM, the dashboard or b!ticket status.
export function describeTicketIssue(issue) {
  const what = issue.kind === 'category' ? 'category' : 'support role';
  return issue.where === 'panel'
    ? `Your panel's ${what} no longer exists.`
    : `The "${issue.label}" ticket type uses a ${what} that no longer exists.`;
}

export function ticketNoticeBody(issues, prefix = process.env.PREFIX || 'b!') {
  const lines = [...new Set(issues.map(describeTicketIssue))];
  const shown = lines.slice(0, 8).map(l => `• ${l}`);
  if (lines.length > 8) shown.push(`• …and ${lines.length - 8} more.`);
  return [
    ...shown,
    '',
    'Tickets still open. A ticket type without its category or role uses the one in your panel settings, and if that\'s gone too, it goes without.',
    '',
    `**To fix it:** on the dashboard's Tickets page, under Config, press "Use the panel's settings" or pick new ones. A ticket type's own category and role take priority over the panel's, so changing only the panel won't fix a ticket type. With commands, use \`${prefix}ticket option category <emoji> <categoryId|off>\`.`,
  ].join('\n');
}

// Removes settings on ticket types that point at something deleted, so they use
// the panel's again. Only ever clears a value already known to be dead.
export function clearDeadOptionTargets(guildId, issues) {
  let cleared = 0;
  for (const i of issues) {
    if (i.where !== 'option') continue;
    cleared += (i.kind === 'category' ? q.clearCategory : q.clearRole).run(i.optionId, guildId).changes;
  }
  return cleared;
}

// ─── Clearing what Fluxer confirms is deleted (2026-11-16) ────────────────────
// The notice alone left dead settings in place until an owner acted, and a
// ticket opened right after a restart (before a server's channels are known)
// still sent the dead category to Fluxer, which answers "Invalid form body".
// Now a setting is cleared once Fluxer itself says the category or role is
// gone, never on the gateway cache's word alone, and the owner is told what
// was removed. A ticket type then uses the panel's setting, and with the
// panel's gone too, tickets open outside any category / without a role.
const SNOWFLAKE = /^\d{15,25}$/;
const status = err => err?.statusCode ?? err?.status ?? err?.httpStatus ?? null;

// true: Fluxer says it's not a category in this server. false: it exists.
// null: couldn't tell (network, rate limit), so nothing is cleared.
async function categoryGone(client, guildId, id) {
  if (!SNOWFLAKE.test(String(id))) return true;
  try {
    const ch = await client.rest.get(`/channels/${id}`);
    return !(ch && ch.type === 4 && (ch.guild_id ?? guildId) === guildId);
  } catch (err) {
    return status(err) === 404 ? true : null;
  }
}
async function rolesOf(client, guildId) {
  try { return new Set((await client.rest.get(`/guilds/${guildId}/roles`) ?? []).map(r => r.id)); }
  catch { return null; }
}

// Checks one server's ticket settings with Fluxer and clears the dead ones.
// Returns the issues it cleared.
export async function clearConfirmedDeadTargets(client, guildId) {
  const guild = client.guilds?.get?.(guildId);
  const loaded = guild?.channels?.size > 0 && guild?.roles?.size > 0;
  // Candidates from the cache when it's loaded, else every stored target.
  const candidates = findTicketIssues(guildId, {
    categoryExists: id => (loaded ? client.channels?.get?.(id)?.type === 4 : false),
    roleExists: id => (loaded ? guild.roles.has(id) : false),
  });
  if (!candidates.length) return [];
  const cleared = [];
  let roleSet;
  const verdict = new Map();
  for (const i of candidates) {
    let gone;
    if (i.kind === 'category') {
      if (!verdict.has(i.id)) verdict.set(i.id, await categoryGone(client, guildId, i.id));
      gone = verdict.get(i.id);
    } else {
      roleSet ??= await rolesOf(client, guildId);
      gone = roleSet ? !roleSet.has(i.id) : null;
    }
    if (gone !== true) continue;
    if (i.where === 'option') clearDeadOptionTargets(guildId, [i]);
    else (i.kind === 'category' ? q.clearPanelCategory : q.clearPanelRole).run(guildId, i.id);
    cleared.push(i);
  }
  if (cleared.length) {
    logger.info(`[TICKET] Cleared ${cleared.length} deleted ticket setting(s) in ${guildId}: ${cleared.map(i => `${i.where}${i.label ? ` "${i.label}"` : ''} ${i.kind} ${i.id}`).join(', ')}`);
    await sendServerNotice(client, {
      guildId, key: NOTICE_KEY, type: 'update',
      title: 'Bloo tidied up your ticket settings',
      body: clearedNoticeBody(guildId, cleared),
    }).catch(err => logger.warn(`[TICKET] Notice for ${guildId} failed: ${err.message}`));
  }
  return cleared;
}

function clearedNoticeBody(guildId, cleared, prefix = process.env.PREFIX || 'b!') {
  const lines = [...new Set(cleared.map(i => {
    const what = i.kind === 'category' ? 'category' : 'support role';
    return i.where === 'panel' ? `• Your panel's ${what} (it had been deleted)` : `• The "${i.label}" ticket type's ${what} (it had been deleted)`;
  }))];
  const config = q.config.get(guildId);
  const noCategory = cleared.some(i => i.kind === 'category') && !config?.category_id;
  return [
    'These pointed at something deleted, so Bloo removed them:',
    ...lines.slice(0, 8), ...(lines.length > 8 ? [`• …and ${lines.length - 8} more.`] : []),
    '',
    'Ticket types without their own category or role now use your panel\'s.',
    noCategory ? `Your panel has no category now either, so new tickets open outside any category. Pick one on the dashboard's Tickets page under Config, or with \`${prefix}ticket category <category id>\`.` : null,
  ].filter(l => l !== null).join('\n');
}

// Shortly after start: every server with ticket targets, one at a time and
// spaced out, so Fluxer sees a handful of requests and not a burst.
export function startTicketTargetSweep(client, { delayMs = 120_000, gapMs = 2_000 } = {}) {
  setTimeout(async () => {
    let total = 0;
    for (const { guild_id } of q.guildsWithTargets.all()) {
      if (!client.guilds?.get?.(guild_id)) continue; // Bloo isn't in it (or it's not loaded): leave it alone
      try { total += (await clearConfirmedDeadTargets(client, guild_id)).length; }
      catch (err) { logger.warn(`[TICKET] Target sweep for ${guild_id} failed: ${err.message}`); }
      await new Promise(r => setTimeout(r, gapMs));
    }
    if (total) logger.info(`[TICKET] Startup sweep cleared ${total} deleted ticket setting(s).`);
  }, delayMs).unref?.();
}

// After a ticket is created: tell the owner once, or take the notice down if
// it's been fixed. Skipped while the cache hasn't loaded, since an empty cache
// would make every setting look deleted.
export async function syncTicketNotice(client, guild, guildId) {
  if (!(guild?.channels?.size > 0) || !(guild?.roles?.size > 0)) return;
  const issues = findTicketIssues(guildId, {
    categoryExists: id => client.channels?.get?.(id)?.type === 4,
    roleExists: id => guild.roles.has(id),
  });
  if (!issues.length) { clearServerNotice(guildId, NOTICE_KEY); return; }
  await sendServerNotice(client, {
    guildId,
    key: NOTICE_KEY,
    type: 'update',
    title: 'Your ticket settings need a quick fix',
    body: ticketNoticeBody(issues),
  });
}
