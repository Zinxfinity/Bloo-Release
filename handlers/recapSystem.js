// ============================================================
//  handlers/recapSystem.js
//
//  The weekly recap: a friendly summary of the server's week, posted to a
//  channel members read (unlike the daily digest, which is for staff).
//    - new members and how many left (analytics only)
//    - messages and active members, and the three most active (analytics only)
//    - members who reached a new level (handlers/levelUpLog.js)
//    - giveaways that ended and how many winners
//    - tickets opened and closed
//
//  Members hidden from the XP leaderboard (xp_users.hidden) are never named.
//  "names off" posts counts only. Configured with b!recap or on the
//  dashboard's Digest page; posted once a week on the chosen UTC day and hour
//  by the hourly job in digestJob.js.
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';
import { isGuildBlocked } from './guildBlacklist.js';
import { levelUpsBetween } from './levelUpLog.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS recap_config (
    guild_id     TEXT PRIMARY KEY,
    enabled      INTEGER NOT NULL DEFAULT 0,
    channel_id   TEXT,
    weekday      INTEGER NOT NULL DEFAULT 1,
    hour_utc     INTEGER NOT NULL DEFAULT 17,
    names        INTEGER NOT NULL DEFAULT 1,
    last_posted  TEXT
  );
`);

export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
export const dayName = d => WEEKDAYS[d][0].toUpperCase() + WEEKDAYS[d].slice(1);

export function getRecapConfig(guildId) {
  return db.prepare('SELECT * FROM recap_config WHERE guild_id = ?').get(guildId)
    ?? { guild_id: guildId, enabled: 0, channel_id: null, weekday: 1, hour_utc: 17, names: 1, last_posted: null };
}

export class RecapError extends Error {}

// Validates and saves; the command and the dashboard both call this.
export function setRecapConfig(guildId, fields = {}) {
  const out = {};
  if ('enabled' in fields) out.enabled = fields.enabled ? 1 : 0;
  if ('names' in fields) out.names = fields.names ? 1 : 0;
  if ('channel_id' in fields) {
    const v = fields.channel_id == null || fields.channel_id === '' ? null : String(fields.channel_id);
    if (v && !/^\d{5,25}$/.test(v)) throw new RecapError('That isn\'t a channel.');
    out.channel_id = v;
  }
  if ('weekday' in fields) {
    const d = typeof fields.weekday === 'string' && isNaN(Number(fields.weekday))
      ? WEEKDAYS.findIndex(w => w.startsWith(fields.weekday.toLowerCase().slice(0, 3)))
      : Number(fields.weekday);
    if (!Number.isInteger(d) || d < 0 || d > 6) throw new RecapError('Pick a day of the week, like monday.');
    out.weekday = d;
  }
  if ('hour_utc' in fields) {
    const h = Number(fields.hour_utc);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new RecapError('The hour is 0 to 23, in UTC.');
    out.hour_utc = h;
  }
  if (out.enabled && !(out.channel_id ?? getRecapConfig(guildId).channel_id)) throw new RecapError('Pick a channel for the recap first.');
  db.prepare('INSERT OR IGNORE INTO recap_config (guild_id) VALUES (?)').run(guildId);
  const keys = Object.keys(out);
  if (keys.length) db.prepare(`UPDATE recap_config SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE guild_id = ?`).run(...keys.map(k => out[k]), guildId);
  return getRecapConfig(guildId);
}

// ── Data ─────────────────────────────────────────────────────
const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

// The 7 days before `endMs`.
export function buildRecap(guildId, endMs = Date.now()) {
  const startMs = endMs - 7 * 86400_000;
  const startS = Math.floor(startMs / 1000), endS = Math.floor(endMs / 1000);
  // Never named: members hidden from this server's leaderboard, and anyone
  // who set their stats private (the same people the XP leaderboard skips).
  const hidden = new Set([
    ...safe(() => db.prepare('SELECT user_id FROM xp_users WHERE guild_id = ? AND hidden = 1').all(guildId).map(r => r.user_id), []),
    ...safe(() => db.prepare('SELECT user_id FROM user_preferences WHERE stats_private = 1').all().map(r => r.user_id), []),
  ]);
  const analytics = safe(() => !!db.prepare('SELECT enabled FROM analytics_config WHERE guild_id = ?').get(guildId)?.enabled, false);

  const r = { startMs, endMs, analytics, joins: 0, leaves: 0, messages: 0, active: 0, top: [], levelUps: [], giveaways: 0, winners: 0, ticketsOpened: 0, ticketsClosed: 0 };
  if (analytics) {
    r.joins = safe(() => db.prepare('SELECT COUNT(*) c FROM analytics_joins WHERE guild_id = ? AND ts >= ? AND ts < ?').get(guildId, startMs, endMs).c, 0);
    r.leaves = safe(() => db.prepare('SELECT COUNT(*) c FROM analytics_leaves WHERE guild_id = ? AND ts >= ? AND ts < ?').get(guildId, startMs, endMs).c, 0);
    const from = isoDay(startMs), to = isoDay(endMs - 1);
    const act = safe(() => db.prepare('SELECT COUNT(DISTINCT user_id) au, COALESCE(SUM(msg_count), 0) mc FROM analytics_activity WHERE guild_id = ? AND date >= ? AND date <= ?').get(guildId, from, to), null);
    r.active = act?.au ?? 0;
    r.messages = act?.mc ?? 0;
    r.top = safe(() => db.prepare(`SELECT user_id, SUM(msg_count) n FROM analytics_activity WHERE guild_id = ? AND date >= ? AND date <= ?
      GROUP BY user_id ORDER BY n DESC LIMIT 12`).all(guildId, from, to), []).filter(t => !hidden.has(t.user_id)).slice(0, 3);
  }
  r.levelUps = levelUpsBetween(guildId, startS, endS).filter(l => !hidden.has(l.user_id));
  const gws = safe(() => db.prepare("SELECT id, winners FROM giveaways WHERE guild_id = ? AND status = 'ended' AND ends_at >= ? AND ends_at < ?").all(guildId, startS, endS), []);
  r.giveaways = gws.length;
  r.winners = gws.reduce((n, g) => { try { return n + (JSON.parse(g.winners || '[]').length || 0); } catch { return n; } }, 0);
  r.ticketsOpened = safe(() => db.prepare('SELECT COUNT(*) c FROM ticket_cases WHERE guild_id = ? AND opened_at >= ? AND opened_at < ?').get(guildId, startS, endS).c, 0);
  r.ticketsClosed = safe(() => db.prepare('SELECT COUNT(*) c FROM ticket_cases WHERE guild_id = ? AND closed_at >= ? AND closed_at < ?').get(guildId, startS, endS).c, 0);
  return r;
}

export const recapIsEmpty = r => !(r.joins || r.messages || r.levelUps.length || r.giveaways || r.ticketsOpened || r.ticketsClosed);

const n = v => Number(v ?? 0).toLocaleString('en-GB');
const plural = (v, one, many) => `${n(v)} ${v === 1 ? one : many}`;
const fmtDay = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

// The message for a recap. names=false leaves every member out.
export function recapEmbed(r, { names = true, serverName = null } = {}) {
  const lines = [];
  if (r.analytics) {
    const net = r.joins - r.leaves;
    lines.push(`👋 **${plural(r.joins, 'new member', 'new members')}**${r.leaves ? ` (${n(r.leaves)} left, ${net >= 0 ? '+' : ''}${n(net)} overall)` : ''}`);
    lines.push(`💬 **${plural(r.messages, 'message', 'messages')}** from ${plural(r.active, 'member', 'members')}`);
  }
  if (r.levelUps.length) lines.push(`⭐ **${plural(r.levelUps.length, 'member', 'members')}** reached a new level`);
  if (r.giveaways) lines.push(`🎉 **${plural(r.giveaways, 'giveaway', 'giveaways')}** ended, with ${plural(r.winners, 'winner', 'winners')}`);
  if (r.ticketsOpened || r.ticketsClosed) lines.push(`🎫 **${plural(r.ticketsClosed, 'ticket', 'tickets')}** closed, ${n(r.ticketsOpened)} opened`);
  if (!lines.length) lines.push('A quiet week. See you next week.');

  const fields = [];
  if (names && r.top.length) {
    fields.push({ name: 'Most active', value: r.top.map((t, i) => `${['🥇', '🥈', '🥉'][i]} <@${t.user_id}> · ${plural(Number(t.n), 'message', 'messages')}`).join('\n'), inline: true });
  }
  if (names && r.levelUps.length) {
    const shown = r.levelUps.slice(0, 6).map(l => `<@${l.user_id}> → level ${l.level}`);
    if (r.levelUps.length > 6) shown.push(`and ${n(r.levelUps.length - 6)} more`);
    fields.push({ name: 'Levelled up', value: shown.join('\n'), inline: true });
  }
  return {
    color: 0x4ade80,
    title: `${serverName ? `${serverName}: ` : ''}the week of ${fmtDay(r.startMs)}`.slice(0, 250),
    description: lines.join('\n'),
    fields,
    footer: { text: 'Weekly recap from Bloo' },
    timestamp: new Date(r.endMs).toISOString(),
  };
}

// ── Posting ──────────────────────────────────────────────────
// A week key so a recap posts once per week whatever the hour.
const weekKey = (ms = Date.now()) => {
  const d = new Date(ms);
  const day = Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400_000);
  return `${d.getUTCFullYear()}-${String(Math.floor(day / 7)).padStart(2, '0')}`;
};

const retry = new Set();

export async function runRecapJob(client) {
  const now = new Date();
  const due = db.prepare('SELECT * FROM recap_config WHERE enabled = 1 AND channel_id IS NOT NULL').all()
    .filter(c => (c.weekday === now.getUTCDay() && c.hour_utc === now.getUTCHours()) || retry.has(c.guild_id))
    .filter(c => c.last_posted !== weekKey());
  for (const cfg of due) {
    if (isGuildBlocked(cfg.guild_id)) continue;
    try {
      const r = buildRecap(cfg.guild_id);
      if (!recapIsEmpty(r)) {
        const guild = await client.rest.get(`/guilds/${cfg.guild_id}`).catch(() => null);
        await client.rest.post(`/channels/${cfg.channel_id}/messages`, {
          body: { embeds: [recapEmbed(r, { names: !!cfg.names, serverName: guild?.name ?? null })], allowed_mentions: { parse: [] } },
        });
      }
      db.prepare('UPDATE recap_config SET last_posted = ? WHERE guild_id = ?').run(weekKey(), cfg.guild_id);
      retry.delete(cfg.guild_id);
      logger.info(`[RECAP] Posted the weekly recap for ${cfg.guild_id}${recapIsEmpty(r) ? ' (quiet week, skipped)' : ''}`);
    } catch (err) {
      const status = err?.status ?? err?.statusCode;
      if (status === 404 || status === 403) {
        // Channel gone or closed to Bloo: stop rather than fail every week.
        setRecapConfig(cfg.guild_id, { enabled: 0 });
        retry.delete(cfg.guild_id);
        logger.info(`[RECAP] Turned off the recap for ${cfg.guild_id}: ${err.message}`);
      } else {
        retry.add(cfg.guild_id);
        logger.warn(`[RECAP] Recap failed for ${cfg.guild_id}, trying again next hour: ${err.message}`);
      }
    }
  }
}
