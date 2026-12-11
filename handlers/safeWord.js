// ============================================================
//  handlers/safeWord.js
//
//  Safeword (suggested by ohsnapseabass#6969, 7 December 2026): a phrase
//  any allowed member can say when something is going wrong and no
//  moderator is around. Bloo then does what the server chose for a set
//  time: slowmode in that channel, lock channels, switch Raid Mode on,
//  and post an alert, optionally pinging a role. When the time is up
//  everything goes back as it was.
//
//  Off by default. Shared by b!safeword and the dashboard's Safeword page,
//  so both use the same limits and checks.
//
//  How a message is matched: the whole message must be one of the
//  server's phrases (case, spacing and closing punctuation ignored), so
//  the phrase inside a normal sentence never sets it off.
//
//  Who can use it: everyone, or only members with one of the chosen roles.
//  Bypass users and roles, and staff, can always use it and skip the
//  limits.
//
//  Limits, all per server and changeable: uses per member and uses per
//  channel in the last 24 hours (0 = no limit). Saying it again while
//  it's running extends it (and covers the new channel) and counts as a
//  use. Going past a limit does nothing except a short DM; the server can
//  also time the member out or warn them after a number of over-limit
//  attempts (a warning counts toward the server's warn thresholds).
//
//  Reversal: what Bloo changed is stored in safeword_active, and
//  startSafewordPoller undoes it when the time is up, also after a
//  restart. Only what Bloo itself changed is undone: a channel staff had
//  already locked stays locked, slowmode staff changed in the meantime is
//  left alone, and Raid Mode is only switched off if Bloo switched it on.
//  The dashboard ends one early by setting ends_at to now; the bot's
//  poller does the rest within 20 seconds.
//
//  Records: every attempt (who, where, when, refused or not) is kept for
//  30 days for the limits and the dashboard's recent list. It's on the
//  privacy page and listed under My Data as a kept record.
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';
import { getMemberRoleIds } from '../config/guildPermissions.js';

export class SafewordError extends Error {}

db.exec(`
  CREATE TABLE IF NOT EXISTS safeword_config (
    guild_id         TEXT PRIMARY KEY,
    enabled          INTEGER NOT NULL DEFAULT 0,
    phrases          TEXT    NOT NULL DEFAULT '[]',
    delete_trigger   INTEGER NOT NULL DEFAULT 0,
    trigger_mode     TEXT    NOT NULL DEFAULT 'everyone',
    trigger_roles    TEXT    NOT NULL DEFAULT '[]',
    bypass_roles     TEXT    NOT NULL DEFAULT '[]',
    bypass_users     TEXT    NOT NULL DEFAULT '[]',
    duration_s       INTEGER NOT NULL DEFAULT 600,
    act_slowmode     INTEGER NOT NULL DEFAULT 1,
    slowmode_s       INTEGER NOT NULL DEFAULT 30,
    act_lock         INTEGER NOT NULL DEFAULT 0,
    lock_channels    TEXT    NOT NULL DEFAULT '[]',
    act_raidmode     INTEGER NOT NULL DEFAULT 0,
    act_ping         INTEGER NOT NULL DEFAULT 0,
    ping_role_id     TEXT,
    alert_channel_id TEXT,
    user_daily       INTEGER NOT NULL DEFAULT 2,
    channel_daily    INTEGER NOT NULL DEFAULT 5,
    over_action      TEXT    NOT NULL DEFAULT 'none',
    over_after       INTEGER NOT NULL DEFAULT 3,
    over_timeout_s   INTEGER NOT NULL DEFAULT 600,
    updated_at       INTEGER
  );
  CREATE TABLE IF NOT EXISTS safeword_uses (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    channel_id TEXT    NOT NULL,
    at         INTEGER NOT NULL,
    refused    TEXT
  );
  CREATE INDEX IF NOT EXISTS safeword_uses_guild ON safeword_uses (guild_id, at);
  CREATE TABLE IF NOT EXISTS safeword_active (
    guild_id         TEXT PRIMARY KEY,
    user_id          TEXT    NOT NULL,
    channel_id       TEXT    NOT NULL,
    started_at       INTEGER NOT NULL,
    ends_at          INTEGER NOT NULL,
    undo             TEXT    NOT NULL DEFAULT '{}',
    alert_channel_id TEXT,
    test             INTEGER NOT NULL DEFAULT 0
  );
`);

// ── Limits ───────────────────────────────────────────────────
export const MAX_PHRASES = 5;
export const PHRASE_MIN = 2, PHRASE_MAX = 100;
export const DURATION_MIN = 60, DURATION_MAX = 86400;      // 1 minute to 24 hours
export const SLOWMODE_MIN = 1, SLOWMODE_MAX = 21600;       // Fluxer's slowmode cap
export const TIMEOUT_MIN = 60, TIMEOUT_MAX = 28 * 86400;   // Fluxer's timeout cap
export const USER_DAILY_MAX = 50, CHANNEL_DAILY_MAX = 100;
export const OVER_AFTER_MAX = 20;
export const MAX_LIST = 25;                                // roles, users, lock channels
const WINDOW_S = 86400;
const KEEP_S = 30 * 86400;
const SNOWFLAKE = /^\d{15,22}$/;

const stmts = {
  get:      db.prepare('SELECT * FROM safeword_config WHERE guild_id = ?'),
  ensure:   db.prepare('INSERT OR IGNORE INTO safeword_config (guild_id) VALUES (?)'),
  enabled:  db.prepare('SELECT guild_id FROM safeword_config WHERE guild_id = ? AND enabled = 1'),
  addUse:   db.prepare('INSERT INTO safeword_uses (guild_id, user_id, channel_id, at, refused) VALUES (?, ?, ?, unixepoch(), ?)'),
  userUses: db.prepare('SELECT COUNT(*) n FROM safeword_uses WHERE guild_id = ? AND user_id = ? AND refused IS NULL AND at > unixepoch() - ?'),
  chanUses: db.prepare('SELECT COUNT(*) n FROM safeword_uses WHERE guild_id = ? AND channel_id = ? AND refused IS NULL AND at > unixepoch() - ?'),
  refusals: db.prepare('SELECT COUNT(*) n FROM safeword_uses WHERE guild_id = ? AND user_id = ? AND refused IS NOT NULL AND at > unixepoch() - ?'),
  recent:   db.prepare('SELECT user_id, channel_id, at, refused FROM safeword_uses WHERE guild_id = ? ORDER BY at DESC, id DESC LIMIT ?'),
  prune:    db.prepare('DELETE FROM safeword_uses WHERE at < unixepoch() - ?'),
  active:   db.prepare('SELECT * FROM safeword_active WHERE guild_id = ?'),
  due:      db.prepare('SELECT * FROM safeword_active WHERE ends_at <= unixepoch() LIMIT 25'),
  start:    db.prepare('INSERT INTO safeword_active (guild_id, user_id, channel_id, started_at, ends_at, undo, alert_channel_id, test) VALUES (?, ?, ?, unixepoch(), ?, ?, ?, ?)'),
  update:   db.prepare('UPDATE safeword_active SET ends_at = ?, undo = ? WHERE guild_id = ?'),
  endNow:   db.prepare('UPDATE safeword_active SET ends_at = unixepoch() WHERE guild_id = ?'),
  remove:   db.prepare('DELETE FROM safeword_active WHERE guild_id = ?'),
};

const parseList = s => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

// ── Text helpers ─────────────────────────────────────────────
// What a phrase and a message are compared as: lower case, single spaces,
// no closing punctuation. "Red Alert!!" and "red   alert" both match "red alert".
export const normalizePhrase = text => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?,;:…]+$/u, '').trim();

// 10s, 5m, 2h, 1d, or combinations like 1h30m. A plain number is seconds.
export function parseDuration(input) {
  const s = String(input ?? '').toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = [...s.matchAll(/(\d+)(d|h|m|s)/g)];
  if (!parts.length || parts.map(p => p[0]).join('') !== s) return null;
  return parts.reduce((n, [, v, u]) => n + Number(v) * { d: 86400, h: 3600, m: 60, s: 1 }[u], 0);
}

export function formatDuration(seconds) {
  let s = Math.max(0, Math.round(Number(seconds) || 0));
  const out = [];
  for (const [unit, size] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) {
    if (s >= size) { out.push(`${Math.floor(s / size)}${unit}`); s %= size; }
  }
  return out.join(' ') || '0s';
}

// ── Config ───────────────────────────────────────────────────
export function getSafewordConfig(guildId) {
  stmts.ensure.run(guildId);
  const row = stmts.get.get(guildId);
  return {
    ...row,
    phrases: parseList(row.phrases),
    trigger_roles: parseList(row.trigger_roles),
    bypass_roles: parseList(row.bypass_roles),
    bypass_users: parseList(row.bypass_users),
    lock_channels: parseList(row.lock_channels),
  };
}

const intIn = (name, v, min, max) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new SafewordError(`${name} must be a whole number from ${min} to ${max}.`);
  return n;
};
const secondsIn = (name, v, min, max) => {
  const n = typeof v === 'number' ? v : parseDuration(v);
  if (n == null || !Number.isFinite(n)) throw new SafewordError(`Bloo didn't understand that ${name}. Use a number and a unit, like 30s, 10m or 2h.`);
  if (n < min || n > max) throw new SafewordError(`${name[0].toUpperCase()}${name.slice(1)} must be between ${formatDuration(min)} and ${formatDuration(max)}.`);
  return Math.round(n);
};
const idList = (name, v) => {
  const list = [...new Set((Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map(x => String(x).replace(/[<@&#!>]/g, '').trim()).filter(Boolean))];
  if (list.some(x => !SNOWFLAKE.test(x))) throw new SafewordError(`${name} must be IDs or mentions.`);
  if (list.length > MAX_LIST) throw new SafewordError(`${name} can hold up to ${MAX_LIST}.`);
  return list;
};
const flag = v => (v === true || v === 1 || v === '1' || v === 'on' || v === 'true' ? 1 : 0);
const optId = (name, v) => {
  if (v == null || v === '') return null;
  const id = String(v).replace(/[<@&#!>]/g, '').trim();
  if (!SNOWFLAKE.test(id)) throw new SafewordError(`${name} must be an ID or a mention.`);
  return id;
};

export function cleanPhrases(list) {
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    const n = normalizePhrase(p);
    if (!n) continue;
    if (n.length < PHRASE_MIN || n.length > PHRASE_MAX) throw new SafewordError(`A phrase must be ${PHRASE_MIN} to ${PHRASE_MAX} characters.`);
    if (!out.includes(n)) out.push(n);
  }
  if (out.length > MAX_PHRASES) throw new SafewordError(`A server can have up to ${MAX_PHRASES} phrases.`);
  return out;
}

// Validate and save any of the fields. Unknown fields are refused, so a
// typo in the dashboard or the command can't silently do nothing.
const FIELDS = {
  enabled: flag,
  phrases: v => JSON.stringify(cleanPhrases(v)),
  delete_trigger: flag,
  trigger_mode: v => { if (v !== 'everyone' && v !== 'roles') throw new SafewordError('Who can use it must be "everyone" or "roles".'); return v; },
  trigger_roles: v => JSON.stringify(idList('Allowed roles', v)),
  bypass_roles: v => JSON.stringify(idList('Bypass roles', v)),
  bypass_users: v => JSON.stringify(idList('Bypass members', v)),
  duration_s: v => secondsIn('duration', v, DURATION_MIN, DURATION_MAX),
  act_slowmode: flag,
  slowmode_s: v => secondsIn('slowmode', v, SLOWMODE_MIN, SLOWMODE_MAX),
  act_lock: flag,
  lock_channels: v => JSON.stringify(idList('Channels to lock', v)),
  act_raidmode: flag,
  act_ping: flag,
  ping_role_id: v => optId('The role to ping', v),
  alert_channel_id: v => optId('The alert channel', v),
  user_daily: v => intIn('Uses per member', v, 0, USER_DAILY_MAX),
  channel_daily: v => intIn('Uses per channel', v, 0, CHANNEL_DAILY_MAX),
  over_action: v => { if (!['none', 'warn', 'timeout'].includes(v)) throw new SafewordError('Overuse must be "none", "warn" or "timeout".'); return v; },
  over_after: v => intIn('Over-limit attempts before acting', v, 1, OVER_AFTER_MAX),
  over_timeout_s: v => secondsIn('timeout', v, TIMEOUT_MIN, TIMEOUT_MAX),
};

export function setSafewordConfig(guildId, patch) {
  const clean = {};
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!FIELDS[k]) throw new SafewordError(`Unknown safeword setting: ${k}`);
    clean[k] = FIELDS[k](v);
  }
  const keys = Object.keys(clean);
  if (!keys.length) return getSafewordConfig(guildId);
  stmts.ensure.run(guildId);
  db.prepare(`UPDATE safeword_config SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = unixepoch() WHERE guild_id = ?`)
    .run(...keys.map(k => clean[k]), guildId);
  // A safeword with no phrase can't be used, and a ping with no role has
  // nobody to ping: both switch themselves off. Asking for either outright
  // is an error; removing the last phrase just says it was switched off.
  let cfg = getSafewordConfig(guildId);
  const notes = [];
  if (cfg.enabled && !cfg.phrases.length) {
    db.prepare('UPDATE safeword_config SET enabled = 0 WHERE guild_id = ?').run(guildId);
    if (clean.enabled) throw new SafewordError('Add a phrase before switching the safeword on.');
    notes.push('There are no phrases left, so the safeword is now off.');
  }
  if (cfg.act_ping && !cfg.ping_role_id) {
    db.prepare('UPDATE safeword_config SET act_ping = 0 WHERE guild_id = ?').run(guildId);
    if (clean.act_ping) throw new SafewordError('Choose a role to ping first.');
  }
  if (notes.length) cfg = getSafewordConfig(guildId);
  return Object.assign(cfg, { notes });
}

// What the safeword does, as short lines for the command and the alert.
export function describeActions(cfg) {
  const lines = [];
  if (cfg.act_slowmode) lines.push(`Slowmode of ${formatDuration(cfg.slowmode_s)} in the channel it's used in`);
  if (cfg.act_lock) lines.push(cfg.lock_channels.length ? `Lock ${cfg.lock_channels.map(id => `<#${id}>`).join(', ')}` : 'Lock the channel it\'s used in');
  if (cfg.act_raidmode) lines.push('Turn Raid Mode on');
  if (cfg.act_ping && cfg.ping_role_id) lines.push(`Ping <@&${cfg.ping_role_id}>`);
  return lines;
}

export function getActiveSafeword(guildId) {
  const row = stmts.active.get(guildId);
  if (!row) return null;
  let undo = {};
  try { undo = JSON.parse(row.undo || '{}'); } catch { /* corrupt row */ }
  return { ...row, undo };
}

export function recentSafewordUses(guildId, limit = 20) {
  return stmts.recent.all(guildId, Math.min(Math.max(Number(limit) || 20, 1), 100));
}

// Ask the bot to end a running safeword now. Used by the dashboard, which
// runs in its own process: the bot's poller undoes the changes.
export function requestSafewordEnd(guildId) {
  return stmts.endNow.run(guildId).changes > 0;
}

// ── The message check ────────────────────────────────────────
// Called from events/guild/messageCreate.js after automod, the word filter
// and link enforcement, so a message they removed never sets it off.
// Returns true when the message was a safeword (used or refused), so it
// isn't also read as a command.
const dmSent = new Map(); // guild:user -> last refusal DM time, at most one every 10 minutes
export async function runSafeword(client, message) {
  const guildId = message.guildId;
  const userId = message.author?.id;
  if (!guildId || !userId || !message.content) return false;
  if (!stmts.enabled.get(guildId)) return false;
  const { isGuildBlocked } = await import('./guildBlacklist.js');
  if (isGuildBlocked(guildId)) return false;

  const cfg = getSafewordConfig(guildId);
  const said = normalizePhrase(message.content);
  if (!said || !cfg.phrases.includes(said)) return false;

  const roleIds = [...getMemberRoleIds(message.member ?? {})].map(String);
  const { isStaff } = await import('./staffSystem.js');
  const bypass = cfg.bypass_users.includes(userId)
    || roleIds.some(r => cfg.bypass_roles.includes(r))
    || await isStaff(client, guildId, userId);

  // Not allowed to use it: treated as a normal message.
  if (!bypass && cfg.trigger_mode === 'roles' && !roleIds.some(r => cfg.trigger_roles.includes(r))) return false;

  const channelId = message.channelId;
  if (!bypass) {
    const refused = cfg.user_daily > 0 && stmts.userUses.get(guildId, userId, WINDOW_S).n >= cfg.user_daily ? 'user_limit'
      : cfg.channel_daily > 0 && stmts.chanUses.get(guildId, channelId, WINDOW_S).n >= cfg.channel_daily ? 'channel_limit'
        : null;
    if (refused) {
      stmts.addUse.run(guildId, userId, channelId, refused);
      await refuse(client, message, cfg, refused);
      return true;
    }
  }

  stmts.addUse.run(guildId, userId, channelId, null);
  if (cfg.delete_trigger) message.delete?.().catch?.(() => {});
  await triggerSafeword(client, guildId, channelId, userId, cfg).catch(err =>
    logger.warn(`[SAFEWORD] Trigger failed in ${guildId}:`, err.message));
  return true;
}

async function refuse(client, message, cfg, reason) {
  const guildId = message.guildId, userId = message.author.id;
  const key = `${guildId}:${userId}`;
  if (Date.now() - (dmSent.get(key) ?? 0) > 10 * 60_000) {
    dmSent.set(key, Date.now());
    if (dmSent.size > 5000) dmSent.delete(dmSent.keys().next().value);
    const why = reason === 'user_limit'
      ? `you've used it ${cfg.user_daily} time${cfg.user_daily === 1 ? '' : 's'} in the last 24 hours, which is this server's limit`
      : `it has been used ${cfg.channel_daily} time${cfg.channel_daily === 1 ? '' : 's'} in that channel in the last 24 hours, which is this server's limit`;
    try {
      const dm = await client.rest.post('/users/@me/channels', { body: { recipient_id: userId } });
      if (dm?.id) await client.rest.post(`/channels/${dm.id}/messages`, { body: { content: `The safeword didn't do anything this time: ${why}. If something is wrong, contact a moderator directly.` } });
    } catch { /* DMs closed */ }
  }

  // A punishment counter linked to the safeword takes every refused
  // attempt and replaces the overuse setting below.
  const { reportOffence } = await import('./punishments.js');
  const ladder = await reportOffence(client, {
    guildId, userId, username: message.author.username, member: message.member, source: 'safeword',
    reason: reason === 'user_limit' ? 'Used the safeword past the member limit' : 'Used the safeword past the channel limit', channelId: message.channelId,
    isBot: !!message.author?.bot,
  }).catch(() => null);
  if (ladder?.handled) return;

  if (cfg.over_action === 'none') return;
  const count = stmts.refusals.get(guildId, userId, WINDOW_S).n;
  if (count % cfg.over_after !== 0) return;
  const user = { id: userId, username: message.author.username };
  const reasonText = `Used the safeword past the limit (${count} time${count === 1 ? '' : 's'} in 24 hours)`;
  try {
    const { autoWarn, recordAutoCase } = await import('./autoModCase.js');
    if (cfg.over_action === 'warn') {
      await autoWarn(client, guildId, user, reasonText, 'Safeword');
    } else {
      const until = new Date(Date.now() + cfg.over_timeout_s * 1000).toISOString();
      await client.rest.patch(`/guilds/${guildId}/members/${userId}`, { body: { communication_disabled_until: until } });
      await recordAutoCase(client, guildId, user, 'timeout', reasonText, 'Safeword', [{ name: 'Duration', value: formatDuration(cfg.over_timeout_s), inline: true }]);
    }
  } catch (err) {
    logger.warn(`[SAFEWORD] Overuse ${cfg.over_action} failed for ${userId} in ${guildId}:`, err.message);
  }
}

// ── Starting, extending and ending ───────────────────────────
// Applies the actions for one channel and adds what changed to undo.
// Returns lines saying what was done this time.
async function applyActions(client, guildId, channelId, cfg, undo) {
  undo.slowmode ??= [];
  undo.locked ??= [];
  const done = [];

  if (cfg.act_slowmode && !undo.slowmode.some(s => s.channel_id === channelId)) {
    try {
      const ch = await client.rest.get(`/channels/${channelId}`);
      const prev = Number(ch?.rate_limit_per_user ?? 0);
      if (prev < cfg.slowmode_s) {
        await client.rest.patch(`/channels/${channelId}`, { body: { rate_limit_per_user: cfg.slowmode_s } });
        undo.slowmode.push({ channel_id: channelId, prev, set: cfg.slowmode_s });
        done.push(`Slowmode ${formatDuration(cfg.slowmode_s)} in <#${channelId}>`);
      }
    } catch (err) {
      done.push(`⚠️ Couldn't set slowmode in <#${channelId}> (Bloo needs Manage Channels)`);
      logger.warn(`[SAFEWORD] Slowmode failed in ${channelId}:`, err.message);
    }
  }

  if (cfg.act_lock) {
    const { lockChannel } = await import('../commands/moderation/lockdown.js');
    const targets = cfg.lock_channels.length ? cfg.lock_channels : [channelId];
    for (const id of targets) {
      if (undo.locked.includes(id)) continue;
      // Already locked by staff: leave it, and leave unlocking it to them.
      if (db.prepare('SELECT 1 FROM channel_lock_snapshots WHERE guild_id = ? AND channel_id = ?').get(guildId, id)) continue;
      if (await lockChannel(client, guildId, id).catch(() => false)) {
        undo.locked.push(id);
        done.push(`Locked <#${id}>`);
      } else {
        done.push(`⚠️ Couldn't lock <#${id}> (Bloo needs Manage Channels and Manage Roles)`);
      }
    }
  }

  // Through the same helper as `b!antiraid raid on`, so both paths switch
  // Raid Mode on the same way.
  if (cfg.act_raidmode && !undo.raidmode) {
    try {
      const { upsert, getConfig } = await import('../commands/moderation/antiraid/helpers.js');
      if (!Number(getConfig(guildId).enabled)) {
        upsert(guildId, { enabled: 1 });
        undo.raidmode = true;
        done.push('Raid Mode on');
      }
    } catch (err) {
      done.push("⚠️ Couldn't turn Raid Mode on");
      logger.warn(`[SAFEWORD] Raid Mode failed in ${guildId}:`, err.message);
    }
  }
  return done;
}

const prefixOf = guildId => {
  try { return db.prepare('SELECT prefix FROM guild_settings WHERE guild_id = ?').get(guildId)?.prefix || process.env.PREFIX || 'b!'; }
  catch { return process.env.PREFIX || 'b!'; }
};

async function postAlert(client, channelId, content, roleId = null) {
  if (!channelId) return;
  await client.rest.post(`/channels/${channelId}/messages`, {
    body: { content, allowed_mentions: { roles: roleId ? [roleId] : [] } },
  }).catch(err => logger.warn(`[SAFEWORD] Alert failed in ${channelId}:`, err.message));
}

// Start one, or extend the one already running (and cover this channel too).
export async function triggerSafeword(client, guildId, channelId, userId, cfg = getSafewordConfig(guildId), { test = false } = {}) {
  const endsAt = Math.floor(Date.now() / 1000) + cfg.duration_s;
  const active = getActiveSafeword(guildId);
  const alertChannel = cfg.alert_channel_id || channelId;

  if (active) {
    const done = await applyActions(client, guildId, channelId, cfg, active.undo);
    const newEnd = Math.max(active.ends_at, endsAt);
    stmts.update.run(newEnd, JSON.stringify(active.undo), guildId);
    await postAlert(client, active.alert_channel_id || alertChannel,
      `🚨 Safeword used again by <@${userId}> in <#${channelId}>. It now ends <t:${newEnd}:R>.${done.length ? `\n${done.map(l => `- ${l}`).join('\n')}` : ''}`);
    return { extended: true, endsAt: newEnd, done };
  }

  const undo = {};
  // Saved before the actions run, so a restart part-way still undoes them.
  stmts.start.run(guildId, userId, channelId, endsAt, '{}', alertChannel, test ? 1 : 0);
  const done = await applyActions(client, guildId, channelId, cfg, undo);
  stmts.update.run(endsAt, JSON.stringify(undo), guildId);

  const ping = cfg.act_ping && cfg.ping_role_id ? cfg.ping_role_id : null;
  await postAlert(client, alertChannel,
    `${ping ? `<@&${ping}> ` : ''}🚨 **${test ? 'Safeword test' : 'Safeword used'}** by <@${userId}> in <#${channelId}>.`
    + `${done.length ? `\n${done.map(l => `- ${l}`).join('\n')}` : ''}`
    + `\nEverything goes back <t:${endsAt}:R>. Staff can end it now with \`${prefixOf(guildId)}safeword end\`.`, ping);
  return { extended: false, endsAt, done };
}

// Undo what the safeword changed. by = who ended it early, or null when
// the time ran out.
export async function endSafeword(client, guildId, by = null) {
  const active = getActiveSafeword(guildId);
  if (!active) return null;
  stmts.remove.run(guildId);
  const { undo } = active;
  const problems = [];

  for (const s of undo.slowmode ?? []) {
    try {
      const ch = await client.rest.get(`/channels/${s.channel_id}`);
      // Staff changed it since: their setting stays.
      if (Number(ch?.rate_limit_per_user ?? 0) === s.set) {
        await client.rest.patch(`/channels/${s.channel_id}`, { body: { rate_limit_per_user: s.prev } });
      }
    } catch { problems.push(`slowmode in <#${s.channel_id}>`); }
  }
  if (undo.locked?.length) {
    const { restoreChannel } = await import('../commands/moderation/lockdown.js');
    for (const id of undo.locked) {
      if (!await restoreChannel(client, guildId, id).catch(() => false)) problems.push(`the lock on <#${id}>`);
    }
  }
  if (undo.raidmode) {
    try {
      const { upsert } = await import('../commands/moderation/antiraid/helpers.js');
      upsert(guildId, { enabled: 0 });
    } catch { problems.push('Raid Mode'); }
  }

  await postAlert(client, active.alert_channel_id,
    `✅ ${active.test ? 'Safeword test' : 'Safeword'} ended${by ? ` by <@${by}>` : ''}. ${problems.length ? `Bloo couldn't undo ${problems.join(', ')}; please check ${problems.length === 1 ? 'it' : 'them'} by hand.` : 'Everything it changed is back as it was.'}`);
  return { problems };
}

// ── Poller ───────────────────────────────────────────────────
let timer = null;
let lastPrune = 0;
export function startSafewordPoller(client) {
  if (timer) return;
  const tick = async () => {
    for (const row of stmts.due.all()) {
      await endSafeword(client, row.guild_id).catch(err => {
        logger.warn(`[SAFEWORD] Ending in ${row.guild_id} failed:`, err.message);
        stmts.remove.run(row.guild_id);
      });
    }
    if (Date.now() - lastPrune > 3600_000) {
      lastPrune = Date.now();
      stmts.prune.run(KEEP_S);
    }
  };
  tick().catch(() => {});
  timer = setInterval(() => tick().catch(err => logger.warn('[SAFEWORD] Poller tick failed:', err.message)), 20_000);
  timer.unref?.();
}
