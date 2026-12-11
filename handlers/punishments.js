// ============================================================
//  handlers/punishments.js
//
//  The punishment engine (step 1 of the punishment system, 7 December
//  2026). Servers design their own punishments instead of each feature
//  carrying a fixed one.
//
//  Counters: a server makes as many as it wants (up to MAX_COUNTERS), like
//  "Spam" or "Language". Each has a ladder of steps. A step fires when a
//  member's points on that counter reach its number, and runs up to
//  MAX_ACTIONS actions: DM, warn, timeout, a role for a while, take a
//  role, delete their recent messages, kick, tempban, ban, alert staff,
//  or only record a case.
//
//  Sources: features report offences (config/punishSources.js). A server
//  points each source at any of its counters, with a weight, so one
//  counter can collect several kinds of offence and score them
//  differently. A source with no counter keeps its old fixed action:
//  reportOffence answers handled: false and the feature carries on as
//  before. b!strike adds points to a counter directly.
//
//  Each link from a source to a counter has a mode:
//    escalate  points count and the ladder runs (automatic sources: the
//              feature's own action is skipped)
//    quiet     points count but no step runs, and the feature keeps its
//              own action. Lets a server track first and act later.
//  Manual commands (b!warn, b!mute, b!kick) are off until a server links
//  them; their own action always happens, since a moderator chose it.
//
//  Warnings (step 4): the 'warnings' source counts every warning given
//  anywhere. A live counter linked to it replaces the warning thresholds
//  (sourceTakesOver), and importWarnThresholds turns a server's thresholds
//  into such a counter. The dashboard can't run steps itself, so its warn,
//  mute and kick queue the offence (queueOffence) and the poller reports it.
//
//  Raid Mode: a counter can let Raid Mode's bans skip approval
//  (raid_skip_approval), since nobody can approve a raid one ban at a time.
//
//  How points fade, per counter:
//    window    only offences in the last window_s count
//    stepdown  every stepdown_s without a new offence takes one point off
//    never     everything in the offence log counts (it keeps 90 days)
//  After the last step: repeat it on every new offence, or stop.
//
//  Checks: every offence goes through three pipelines of middleware, the
//  way a dashboard request goes through its route's middleware
//  (punishments/pipeline.js, checks.js, actions.js):
//    offence  once per report: real IDs, server not blocklisted, never Bloo
//             itself, bots only when a moderator counts them, never staff
//    counter  once per counter: switched on, system open here, exempt roles
//             and channels, one offence per BURST_MS (moderators exempt)
//    action   once per action, from that action's route: member still here,
//             Bloo has the permission, Bloo's role is above theirs, the role
//             is safe to give or take, ban approval is set up with nothing
//             already waiting, and the server's per-minute budget
//  A check that stops an action skips that action with its reason (in the
//  moderator's reply and the counter's log); the rest of the step runs. A
//  check that throws stops the run, so a fault never lets a punishment
//  through. Each answer carries a trace of the checks.
//
//  Other safety:
//    - when an offence jumps past several steps, only the highest runs;
//    - bans and tempbans always go through the server's ban approval, and
//      a holding timeout keeps the member quiet until staff decide. It's
//      lifted if the ban is denied or expires. A ban step can't be saved
//      until the server has an approval channel. When the hold can't be
//      given, the request still goes to staff;
//    - test mode records offences separately and runs the action checks
//      without acting, so its log says what would happen or why it
//      couldn't.
//
//  Gate: until the system is released (RELEASED below), the commands work
//  only for bot owners and in test servers they add with
//  `b!punish testserver add`. The engine checks the same gate (the counter
//  pipeline's `open` check): it acts in test servers and on counters a bot
//  owner made. In release-production (config/features.js RELEASE_BUILD) it
//  stays shut for everyone until RELEASED, since the host is a bot owner.
// ============================================================

import db from '../db.js';
import logger from '../utils/logger.js';
import { sourceById } from '../config/punishSources.js';
import { RELEASE_BUILD } from '../config/features.js';
import { offenceChecks, counterChecks, actionChecks } from './punishments/checks.js';
import { ACTION_ROUTES, ORDER, dm } from './punishments/actions.js';

export class PunishError extends Error {}

export const RELEASED = false;
export const MAX_COUNTERS = 20, MAX_STEPS = 25, MAX_ACTIONS = 8;
export const MAX_POINTS = 500, MAX_WEIGHT = 10, MAX_EXEMPT = 25;
export const KEEP_S = 90 * 86400;         // offence log retention
export const MIN_FADE_S = 3600;           // 1 hour
export const MAX_TIMEOUT_S = 28 * 86400;  // Fluxer's timeout cap
export const MAX_TEMPBAN_S = 365 * 86400;
export const MAX_ROLE_S = 365 * 86400;
export const MAX_PURGE_MIN = 60;
export const MAX_TEXT = 500;
const SNOWFLAKE = /^\d{15,22}$/;
const NAME_RE = /^[a-z0-9_-]{1,32}$/i;

db.exec(`
  CREATE TABLE IF NOT EXISTS punish_counters (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id        TEXT    NOT NULL,
    name            TEXT    NOT NULL COLLATE NOCASE,
    enabled         INTEGER NOT NULL DEFAULT 1,
    fade            TEXT    NOT NULL DEFAULT 'window',
    window_s        INTEGER NOT NULL DEFAULT 604800,
    stepdown_s      INTEGER NOT NULL DEFAULT 86400,
    after_last      TEXT    NOT NULL DEFAULT 'repeat',
    test_mode       INTEGER NOT NULL DEFAULT 0,
    raid_skip_approval INTEGER NOT NULL DEFAULT 0,
    log_channel_id  TEXT,
    dm_progress     INTEGER NOT NULL DEFAULT 0,
    exempt_roles    TEXT    NOT NULL DEFAULT '[]',
    exempt_channels TEXT    NOT NULL DEFAULT '[]',
    created_by      TEXT,
    created_at      INTEGER NOT NULL DEFAULT 0,
    UNIQUE (guild_id, name)
  );
  CREATE TABLE IF NOT EXISTS punish_steps (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    counter_id  INTEGER NOT NULL,
    points      INTEGER NOT NULL,
    actions     TEXT    NOT NULL DEFAULT '[]',
    UNIQUE (counter_id, points)
  );
  CREATE TABLE IF NOT EXISTS punish_sources (
    guild_id    TEXT    NOT NULL,
    source      TEXT    NOT NULL,
    counter_id  INTEGER NOT NULL,
    weight      INTEGER NOT NULL DEFAULT 1,
    mode        TEXT    NOT NULL DEFAULT 'escalate',
    PRIMARY KEY (guild_id, source, counter_id)
  );
  CREATE TABLE IF NOT EXISTS punish_offences (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    counter_id  INTEGER NOT NULL,
    source      TEXT    NOT NULL,
    points      INTEGER NOT NULL,
    reason      TEXT,
    channel_id  TEXT,
    at          INTEGER NOT NULL,
    step_points INTEGER,
    test        INTEGER NOT NULL DEFAULT 0,
    by_id       TEXT,
    removed_by  TEXT,
    removed_at  INTEGER
  );
  CREATE INDEX IF NOT EXISTS punish_offences_user ON punish_offences (guild_id, user_id, counter_id, at);
  CREATE TABLE IF NOT EXISTS punish_timed (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    kind        TEXT    NOT NULL,
    role_id     TEXT,
    approval_id INTEGER,
    ends_at     INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS punish_queue (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    username    TEXT,
    source      TEXT    NOT NULL,
    reason      TEXT,
    by_id       TEXT,
    at          INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS punish_test_guilds (
    guild_id  TEXT PRIMARY KEY,
    added_by  TEXT,
    added_at  INTEGER NOT NULL DEFAULT 0
  );
`);

// Columns added after the first build (dev databases made on 7 December).
for (const [table, col, ddl] of [
  ['punish_sources', 'mode', "TEXT NOT NULL DEFAULT 'escalate'"],
  ['punish_counters', 'raid_skip_approval', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
}

const parseList = s => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
const now = () => Math.floor(Date.now() / 1000);

// ── Durations ────────────────────────────────────────────────
export function parseDuration(input) {
  const s = String(input ?? '').toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const parts = [...s.matchAll(/(\d+)(w|d|h|m|s)/g)];
  if (!parts.length || parts.map(p => p[0]).join('') !== s) return null;
  return parts.reduce((n, [, v, u]) => n + Number(v) * { w: 604800, d: 86400, h: 3600, m: 60, s: 1 }[u], 0);
}
export function formatDuration(seconds) {
  let s = Math.max(0, Math.round(Number(seconds) || 0));
  const out = [];
  for (const [u, n] of [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]) if (s >= n) { out.push(`${Math.floor(s / n)}${u}`); s %= n; }
  return out.join(' ') || '0s';
}
const seconds = (name, v, min, max) => {
  const n = typeof v === 'number' ? v : parseDuration(v);
  if (n == null || !Number.isFinite(n)) throw new PunishError(`Bloo didn't understand that ${name}. Use a number and a unit, like 10m, 2h or 7d.`);
  if (n < min || n > max) throw new PunishError(`The ${name} must be between ${formatDuration(min)} and ${formatDuration(max)}.`);
  return Math.round(n);
};

// ── Gate ─────────────────────────────────────────────────────
const gate = {
  has: db.prepare('SELECT 1 FROM punish_test_guilds WHERE guild_id = ?'),
  add: db.prepare('INSERT OR IGNORE INTO punish_test_guilds (guild_id, added_by, added_at) VALUES (?, ?, unixepoch())'),
  remove: db.prepare('DELETE FROM punish_test_guilds WHERE guild_id = ?'),
  list: db.prepare('SELECT * FROM punish_test_guilds ORDER BY added_at'),
};
export async function punishmentsOpen(guildId, userId) {
  if (RELEASED) return true;
  // Self-hosted copies get it once it's released: their host is a bot owner,
  // so the testing gate below would open it for them.
  if (RELEASE_BUILD) return false;
  if (gate.has.get(guildId)) return true;
  const { isBotOwner } = await import('./staffSystem.js');
  return isBotOwner(userId);
}
export const addTestGuild = (guildId, by) => gate.add.run(guildId, by).changes > 0;
export const removeTestGuild = guildId => gate.remove.run(guildId).changes > 0;
export const listTestGuilds = () => gate.list.all();

// ── Counters ─────────────────────────────────────────────────
const q = {
  counters: db.prepare('SELECT * FROM punish_counters WHERE guild_id = ? ORDER BY id'),
  counter: db.prepare('SELECT * FROM punish_counters WHERE guild_id = ? AND name = ?'),
  counterById: db.prepare('SELECT * FROM punish_counters WHERE id = ?'),
  countCounters: db.prepare('SELECT COUNT(*) n FROM punish_counters WHERE guild_id = ?'),
  addCounter: db.prepare('INSERT INTO punish_counters (guild_id, name, created_by, created_at) VALUES (?, ?, ?, unixepoch())'),
  steps: db.prepare('SELECT * FROM punish_steps WHERE counter_id = ? ORDER BY points'),
  step: db.prepare('SELECT * FROM punish_steps WHERE counter_id = ? AND points = ?'),
  sourcesFor: db.prepare(`SELECT s.weight, s.mode AS source_mode, c.* FROM punish_sources s JOIN punish_counters c ON c.id = s.counter_id
                          WHERE s.guild_id = ? AND s.source = ? AND c.enabled = 1`),
  sources: db.prepare('SELECT s.*, c.name FROM punish_sources s JOIN punish_counters c ON c.id = s.counter_id WHERE s.guild_id = ? ORDER BY s.source, c.name'),
  sumSince: db.prepare('SELECT COALESCE(SUM(points), 0) n FROM punish_offences WHERE guild_id = ? AND user_id = ? AND counter_id = ? AND test = ? AND removed_at IS NULL AND at > ?'),
  history: db.prepare('SELECT at, points FROM punish_offences WHERE guild_id = ? AND user_id = ? AND counter_id = ? AND test = ? AND removed_at IS NULL AND at > ? ORDER BY at, id'),
  addOffence: db.prepare('INSERT INTO punish_offences (guild_id, user_id, counter_id, source, points, reason, channel_id, at, test, by_id) VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch(), ?, ?)'),
  setStep: db.prepare('UPDATE punish_offences SET step_points = ? WHERE id = ?'),
};

const shapeCounter = c => c && ({ ...c, exempt_roles: parseList(c.exempt_roles), exempt_channels: parseList(c.exempt_channels) });
const shapeStep = s => s && ({ ...s, actions: parseList(s.actions) });

export const listCounters = guildId => q.counters.all(guildId).map(shapeCounter);
export function getCounter(guildId, name) {
  return shapeCounter(q.counter.get(guildId, String(name ?? '').trim()));
}
function needCounter(guildId, name) {
  const c = getCounter(guildId, name);
  if (!c) throw new PunishError(`There's no counter called "${name}". \`b!punish\` lists them.`);
  return c;
}
export const listSteps = counterId => q.steps.all(counterId).map(shapeStep);
export const listSources = guildId => q.sources.all(guildId);

export function createCounter(guildId, name, by = null) {
  const n = String(name ?? '').trim();
  if (!NAME_RE.test(n)) throw new PunishError('A counter name is 1 to 32 letters, numbers, - or _, with no spaces.');
  if (q.counter.get(guildId, n)) throw new PunishError(`There's already a counter called "${n}".`);
  if (q.countCounters.get(guildId).n >= MAX_COUNTERS) throw new PunishError(`A server can have up to ${MAX_COUNTERS} counters.`);
  q.addCounter.run(guildId, n, by);
  return getCounter(guildId, n);
}

export function renameCounter(guildId, name, newName) {
  const c = needCounter(guildId, name);
  const n = String(newName ?? '').trim();
  if (!NAME_RE.test(n)) throw new PunishError('A counter name is 1 to 32 letters, numbers, - or _, with no spaces.');
  if (n.toLowerCase() !== c.name.toLowerCase() && q.counter.get(guildId, n)) throw new PunishError(`There's already a counter called "${n}".`);
  db.prepare('UPDATE punish_counters SET name = ? WHERE id = ?').run(n, c.id);
  return getCounter(guildId, n);
}

// Removes the counter, its steps and source links. Its offences stay in
// the log (for b!offences) until they age out.
export function deleteCounter(guildId, name) {
  const c = needCounter(guildId, name);
  db.transaction(() => {
    db.prepare('DELETE FROM punish_steps WHERE counter_id = ?').run(c.id);
    db.prepare('DELETE FROM punish_sources WHERE counter_id = ?').run(c.id);
    db.prepare('DELETE FROM punish_counters WHERE id = ?').run(c.id);
  })();
  return c;
}

const COUNTER_FIELDS = {
  enabled: v => (v ? 1 : 0),
  fade: v => { if (!['window', 'stepdown', 'never'].includes(v)) throw new PunishError('Fading must be window, stepdown or never.'); return v; },
  window_s: v => seconds('window', v, MIN_FADE_S, KEEP_S),
  stepdown_s: v => seconds('step-down time', v, MIN_FADE_S, KEEP_S),
  after_last: v => { if (v !== 'repeat' && v !== 'stop') throw new PunishError('After the last step must be repeat or stop.'); return v; },
  test_mode: v => (v ? 1 : 0),
  raid_skip_approval: v => (v ? 1 : 0),
  log_channel_id: v => { if (v == null || v === '') return null; if (!SNOWFLAKE.test(String(v))) throw new PunishError('The log channel must be a channel.'); return String(v); },
  dm_progress: v => (v ? 1 : 0),
  exempt_roles: v => { const l = [...new Set((v ?? []).map(String))]; if (l.some(x => !SNOWFLAKE.test(x)) || l.length > MAX_EXEMPT) throw new PunishError(`Exempt roles must be roles, up to ${MAX_EXEMPT}.`); return JSON.stringify(l); },
  exempt_channels: v => { const l = [...new Set((v ?? []).map(String))]; if (l.some(x => !SNOWFLAKE.test(x)) || l.length > MAX_EXEMPT) throw new PunishError(`Exempt channels must be channels, up to ${MAX_EXEMPT}.`); return JSON.stringify(l); },
};
export function updateCounter(guildId, name, patch) {
  const c = needCounter(guildId, name);
  const clean = {};
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!COUNTER_FIELDS[k]) throw new PunishError(`Unknown counter setting: ${k}`);
    clean[k] = COUNTER_FIELDS[k](v);
  }
  const keys = Object.keys(clean);
  if (keys.length) db.prepare(`UPDATE punish_counters SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => clean[k]), c.id);
  return shapeCounter(q.counterById.get(c.id));
}

// ── Actions ──────────────────────────────────────────────────
// Each action is { type, ...params }. Validated here for the command and
// (later) the dashboard. Order when a step runs: DM first, while Bloo
// still shares a server with them, then the rest, then removals.
export const ACTION_TYPES = ['dm', 'warn', 'timeout', 'role', 'unrole', 'purge', 'alert', 'note', 'kick', 'tempban', 'ban'];

export async function cleanAction(guildId, a) {
  const type = String(a?.type ?? '').toLowerCase();
  const text = t => { const s = String(t ?? '').trim(); if (!s) throw new PunishError('That action needs some text.'); if (s.length > MAX_TEXT) throw new PunishError(`Text can be up to ${MAX_TEXT} characters.`); return s; };
  const id = (name, v) => { const s = String(v ?? '').replace(/[<@&#!>]/g, ''); if (!SNOWFLAKE.test(s)) throw new PunishError(`That action needs a ${name}.`); return s; };
  const approvalChannel = async () => {
    const { getBanConfig } = await import('./banSystem.js');
    if (!getBanConfig(guildId)?.approval_channel) throw new PunishError('Bans from a counter go through ban approval, and this server has no approval channel yet. Set one with `b!ban config channel #channel` first.');
  };
  switch (type) {
    case 'dm': return { type, text: text(a.text) };
    case 'warn': return { type, thresholds: a.thresholds !== false };
    case 'timeout': return { type, duration_s: seconds('timeout', a.duration_s, 60, MAX_TIMEOUT_S) };
    case 'role': return { type, role_id: id('role', a.role_id), duration_s: a.duration_s == null || a.duration_s === '' ? null : seconds('role time', a.duration_s, 60, MAX_ROLE_S) };
    case 'unrole': return { type, role_id: id('role', a.role_id) };
    case 'purge': return { type, minutes: (() => { const m = Number(a.minutes); if (!Number.isInteger(m) || m < 1 || m > MAX_PURGE_MIN) throw new PunishError(`Purge takes 1 to ${MAX_PURGE_MIN} minutes of their messages.`); return m; })() };
    case 'alert': return { type, channel_id: id('channel', a.channel_id), role_id: a.role_id ? id('role', a.role_id) : null };
    case 'note': return { type };
    case 'kick': return { type };
    case 'tempban': await approvalChannel(); return { type, duration_s: seconds('tempban', a.duration_s, 3600, MAX_TEMPBAN_S), hold_s: seconds('holding timeout', a.hold_s ?? 86400, 60, MAX_TIMEOUT_S) };
    case 'ban': await approvalChannel(); return { type, delete_days: a.delete_days ? 1 : 0, hold_s: seconds('holding timeout', a.hold_s ?? 86400, 60, MAX_TIMEOUT_S) };
    default: throw new PunishError(`Unknown action. Use one of: ${ACTION_TYPES.join(', ')}.`);
  }
}

export function describeAction(a) {
  switch (a.type) {
    case 'dm': return `DM: "${a.text.length > 60 ? `${a.text.slice(0, 60)}…` : a.text}"`;
    case 'warn': return a.thresholds ? 'Warn (counts as a warning)' : 'Warn (record only)';
    case 'timeout': return `Timeout ${formatDuration(a.duration_s)}`;
    case 'role': return `Give <@&${a.role_id}>${a.duration_s ? ` for ${formatDuration(a.duration_s)}` : ''}`;
    case 'unrole': return `Take <@&${a.role_id}>`;
    case 'purge': return `Delete their messages from the last ${a.minutes} min in that channel`;
    case 'alert': return `Alert <#${a.channel_id}>${a.role_id ? ` pinging <@&${a.role_id}>` : ''}`;
    case 'note': return 'Record a case only';
    case 'kick': return 'Kick';
    case 'tempban': return `Tempban ${formatDuration(a.duration_s)} (needs approval; timed out ${formatDuration(a.hold_s)} meanwhile)`;
    case 'ban': return `Ban (needs approval; timed out ${formatDuration(a.hold_s)} meanwhile)`;
    default: return a.type;
  }
}

// ── Steps ────────────────────────────────────────────────────
function checkPoints(points) {
  const p = Number(points);
  if (!Number.isInteger(p) || p < 1 || p > MAX_POINTS) throw new PunishError(`A step is a number of points from 1 to ${MAX_POINTS}.`);
  return p;
}
export async function addStepAction(guildId, counterName, points, action) {
  const c = needCounter(guildId, counterName);
  const p = checkPoints(points);
  const clean = await cleanAction(guildId, action);
  const existing = shapeStep(q.step.get(c.id, p));
  if (existing) {
    if (existing.actions.length >= MAX_ACTIONS) throw new PunishError(`A step can have up to ${MAX_ACTIONS} actions.`);
    db.prepare('UPDATE punish_steps SET actions = ? WHERE id = ?').run(JSON.stringify([...existing.actions, clean]), existing.id);
  } else {
    if (q.steps.all(c.id).length >= MAX_STEPS) throw new PunishError(`A counter can have up to ${MAX_STEPS} steps.`);
    db.prepare('INSERT INTO punish_steps (guild_id, counter_id, points, actions) VALUES (?, ?, ?, ?)').run(guildId, c.id, p, JSON.stringify([clean]));
  }
  return shapeStep(q.step.get(c.id, p));
}
// n is the 1-based action number on that step. Removing the last action removes the step.
export function removeStepAction(guildId, counterName, points, n) {
  const c = needCounter(guildId, counterName);
  const step = shapeStep(q.step.get(c.id, checkPoints(points)));
  if (!step) throw new PunishError(`${c.name} has no step at ${points}.`);
  const i = Number(n) - 1;
  if (!Number.isInteger(i) || i < 0 || i >= step.actions.length) throw new PunishError(`That step has actions 1 to ${step.actions.length}.`);
  step.actions.splice(i, 1);
  if (step.actions.length) db.prepare('UPDATE punish_steps SET actions = ? WHERE id = ?').run(JSON.stringify(step.actions), step.id);
  else db.prepare('DELETE FROM punish_steps WHERE id = ?').run(step.id);
  return step.actions.length ? step : null;
}
export function removeStep(guildId, counterName, points) {
  const c = needCounter(guildId, counterName);
  return db.prepare('DELETE FROM punish_steps WHERE counter_id = ? AND points = ?').run(c.id, checkPoints(points)).changes > 0;
}

// ── Sources ──────────────────────────────────────────────────
export const SOURCE_MODES = ['escalate', 'quiet'];
export function setSource(guildId, sourceId, counterName, weight = 1, mode = 'escalate') {
  const src = sourceById(sourceId);
  if (!src) throw new PunishError('Unknown source. `b!punish sources` lists them.');
  if (!src.wired) throw new PunishError(`${src.label} can't feed a counter yet. It comes in a later part of the punishment system.`);
  const c = needCounter(guildId, counterName);
  const w = Number(weight);
  if (!Number.isInteger(w) || w < 1 || w > MAX_WEIGHT) throw new PunishError(`A weight is 1 to ${MAX_WEIGHT}.`);
  const pair = { warnings: 'manual:warn', 'manual:warn': 'warnings' }[src.id];
  if (pair && db.prepare('SELECT 1 FROM punish_sources WHERE guild_id = ? AND source = ? AND counter_id = ?').get(guildId, pair, c.id)) {
    throw new PunishError(`${c.name} already counts ${pair === 'warnings' ? 'every warning' : 'b!warn'}, which would count each b!warn twice. Use one or the other.`);
  }
  const m = String(mode ?? 'escalate').toLowerCase();
  if (!SOURCE_MODES.includes(m)) throw new PunishError('The mode must be escalate (count and run the ladder) or quiet (count only).');
  db.prepare('INSERT INTO punish_sources (guild_id, source, counter_id, weight, mode) VALUES (?, ?, ?, ?, ?) ON CONFLICT(guild_id, source, counter_id) DO UPDATE SET weight = excluded.weight, mode = excluded.mode')
    .run(guildId, src.id, c.id, w, m);
  return { source: src, counter: c, weight: w, mode: m };
}
// counterName null = unlink the source from every counter.
export function unsetSource(guildId, sourceId, counterName = null) {
  const src = sourceById(sourceId);
  if (!src) throw new PunishError('Unknown source. `b!punish sources` lists them.');
  if (!counterName) return db.prepare('DELETE FROM punish_sources WHERE guild_id = ? AND source = ?').run(guildId, src.id).changes;
  const c = needCounter(guildId, counterName);
  return db.prepare('DELETE FROM punish_sources WHERE guild_id = ? AND source = ? AND counter_id = ?').run(guildId, src.id, c.id).changes;
}

// ── Points ───────────────────────────────────────────────────
// A member's current points on a counter, with its fading applied.
export function currentPoints(counter, guildId, userId, at = now()) {
  const test = counter.test_mode ? 1 : 0;
  const floor = at - KEEP_S;
  if (counter.fade === 'never') return q.sumSince.get(guildId, userId, counter.id, test, floor).n;
  if (counter.fade === 'window') return q.sumSince.get(guildId, userId, counter.id, test, Math.max(floor, at - counter.window_s)).n;
  // stepdown: one point off for every stepdown_s with no new offence.
  let total = 0, anchor = null;
  for (const o of q.history.all(guildId, userId, counter.id, test, floor)) {
    if (anchor != null) total = Math.max(0, total - Math.floor((o.at - anchor) / counter.stepdown_s));
    total += o.points;
    anchor = o.at;
  }
  if (anchor != null) total = Math.max(0, total - Math.floor((at - anchor) / counter.stepdown_s));
  return total;
}

// Which step a move from `before` to `after` points runs, if any.
export function stepFor(steps, before, after, afterLast) {
  const crossed = steps.filter(s => s.points > before && s.points <= after);
  if (crossed.length) return crossed[crossed.length - 1];
  const last = steps[steps.length - 1];
  if (last && afterLast === 'repeat' && before >= last.points && after > before) return last;
  return null;
}

// ── Reporting an offence ─────────────────────────────────────
// Called by features (and b!strike). Returns { handled, results }:
// handled is true when at least one live counter took the offence, so
// the feature skips its own old action. Test-mode counters never set it.
//   source   a config/punishSources.js id, or 'strike'
// Each result also says removed: true when a kick or direct ban ran, so
// Raid Mode knows not to send verification to someone who's gone.
//   counter  b!strike only: the counter to add to
//   points   b!strike only: points to add (else the source's weight)
//   manual   a person's decision (b!warn from a moderator): never burst-collapsed
//   excludeCounterId  a counter's own warn step reporting a warning: not back to itself
//   isBot    the offender is a bot (automatic sources skip bots)
// Every check runs through the pipelines in punishments/checks.js. The
// answer carries `trace` (each check and its verdict) and, when the offence
// checks stopped it, `skipped` with the reason.
export async function reportOffence(client, { guildId, userId, username = null, member = null, source, reason = '', channelId = null, counter = null, points = null, by = null, manual: manualFlag = false, excludeCounterId = null, isBot = false }) {
  if (!guildId || !userId) return { handled: false, results: [] };
  const targets = counter
    ? [{ ...counter, weight: points ?? 1 }]
    : q.sourcesFor.all(guildId, source).map(shapeCounter).filter(c => c.id !== excludeCounterId);
  if (!targets.length) return { handled: false, results: [] };

  const manual = manualFlag || source === 'strike' || String(source).startsWith('manual:');
  const trace = [];
  const base = { client, guildId: String(guildId), userId: String(userId), member, source, channelId, manual, counter, isBot, trace };
  const gate = await offenceChecks.run(base);
  if (!gate.ok) {
    if (!gate.quiet) logger.warn(`[PUNISH] Offence from ${source} for ${userId} in ${guildId} not counted: ${gate.why}`);
    return { handled: false, results: [], staff: !!base.staff, skipped: gate.why, trace };
  }

  const results = [];
  let handled = false;
  for (const c of targets) {
    const test = c.test_mode ? 1 : 0;
    const quiet = c.source_mode === 'quiet';
    // Past the `open` check a live escalating counter has replaced the
    // feature's own action, so an exempt member gets nothing from either.
    // Test and quiet links leave the old action on.
    const cctx = { ...base, c };
    const pass = await counterChecks.run(cctx);
    if (cctx.takesOver) handled = true;
    if (!pass.ok) continue;
    const before = currentPoints(c, guildId, userId);
    const pts = Math.max(1, Math.min(MAX_POINTS, Number(c.weight) || 1));
    const offenceId = q.addOffence.run(guildId, userId, c.id, source, pts, String(reason ?? '').slice(0, 300), channelId, test, by).lastInsertRowid;
    const after = before + pts;
    const step = quiet ? null : stepFor(listSteps(c.id), before, after, c.after_last);
    const result = { counter: c.name, before, after, step: step?.points ?? null, done: [], test: !!test, quiet, removed: false, offenceId: Number(offenceId) };
    if (step) {
      q.setStep.run(step.points, offenceId);
      Object.assign(result, await runStep(client, { guildId, userId, username, channelId, counter: c, step, points: after, reason, source, trace, dryRun: !!test }));
    }
    results.push(result);
    await logOffence(client, c, { userId, source, pts, after, step, done: result.done, test, reason });
    if (!test && c.dm_progress) await dmProgress(client, c, userId, after, step).catch(() => {});
  }
  return { handled, results, trace };
}

// For b!warn, b!mute and b!kick after their own action worked. Counts the
// offence on any counter the server linked that command to, and returns a
// line for the moderator's reply (null when it isn't linked).
export async function countManual(client, { guildId, userId, username, kind, reason, channelId, by }) {
  return (await countOffence(client, { guildId, userId, username, source: `manual:${kind}`, reason, channelId, by })).line;
}

// A warning a moderator gave (b!warn): counts on counters linked to
// 'warnings'. handled = a live counter replaces the warning thresholds.
export async function countWarning(client, { guildId, userId, username, reason, channelId, by }) {
  return countOffence(client, { guildId, userId, username, source: 'warnings', reason, channelId, by, manual: true });
}

// reportOffence for a command, with a line for the moderator's reply.
async function countOffence(client, args) {
  try {
    const r = await reportOffence(client, args);
    return { handled: r.handled, line: summarize(r.results) };
  } catch (err) {
    logger.warn(`[PUNISH] Counting ${args.source} failed for ${args.userId} in ${args.guildId}:`, err.message);
    return { handled: false, line: null };
  }
}

function summarize(results) {
  if (!results.length) return null;
  return results.map(x => {
    const head = `${x.test ? '🧪 ' : ''}**${x.counter}**: ${x.before} → ${x.after}`;
    return x.step ? `${head}, step at ${x.step}:${x.done.map(d => `\n- ${d}`).join('')}` : head;
  }).join('\n');
}

// True when a live, switched-on counter takes this source with its ladder,
// so the feature's own action (warn thresholds, for 'warnings') stands down.
export function sourceTakesOver(guildId, source) {
  return !!db.prepare(`SELECT 1 FROM punish_sources s JOIN punish_counters c ON c.id = s.counter_id
                       WHERE s.guild_id = ? AND s.source = ? AND s.mode = 'escalate' AND c.enabled = 1 AND c.test_mode = 0`).get(guildId, source);
}
export function counterFor(guildId, source) {
  return db.prepare(`SELECT c.name FROM punish_sources s JOIN punish_counters c ON c.id = s.counter_id
                     WHERE s.guild_id = ? AND s.source = ? ORDER BY c.enabled DESC, c.test_mode, c.id LIMIT 1`).get(guildId, source)?.name ?? null;
}

// The dashboard's process has no connection to Fluxer, so its warns, mutes
// and kicks are queued here and reported by the bot's poller (30 seconds).
// Only queued when the source feeds a counter at all.
export function queueOffence({ guildId, userId, username = null, source, reason = '', by = null }) {
  if (!db.prepare('SELECT 1 FROM punish_sources WHERE guild_id = ? AND source = ?').get(guildId, source)) return false;
  db.prepare('INSERT INTO punish_queue (guild_id, user_id, username, source, reason, by_id, at) VALUES (?, ?, ?, ?, ?, ?, unixepoch())')
    .run(guildId, userId, username, source, String(reason ?? '').slice(0, 300), by);
  return true;
}

// Turns a server's warning thresholds into a counter fed by every warning,
// which then replaces them (the thresholds stay saved, and apply again if
// the counter is switched off or unlinked). Members keep their count: their
// active warnings from the last 90 days are copied in as offences.
export async function importWarnThresholds(guildId, by = null, name = 'warnings') {
  const { getThresholds, getWarnConfig } = await import('./warnSystem.js');
  const th = getThresholds(guildId);
  if (!th.length) throw new PunishError('This server has no warning thresholds to move. Make a counter with `b!punish add` instead.');
  if (getCounter(guildId, name)) throw new PunishError(`There's already a counter called "${name}". Give the new one another name: \`b!punish import warnings <name>\`.`);
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));
  // Build every action first, so a missing approval channel stops it before anything is made.
  const steps = [];
  for (const t of th) {
    const a = t.action === 'mute' ? { type: 'timeout', duration_s: clamp(t.duration_seconds ?? 600, 60, MAX_TIMEOUT_S) }
      : t.action === 'kick' ? { type: 'kick' }
        : t.action === 'tempban' ? { type: 'tempban', duration_s: clamp(t.duration_seconds ?? 86400, 3600, MAX_TEMPBAN_S) }
          : { type: 'ban', delete_days: 1 };
    steps.push({ points: clamp(t.count, 1, MAX_POINTS), action: await cleanAction(guildId, a) });
  }
  const cfg = getWarnConfig(guildId) ?? {};
  const decay = cfg.decay_enabled && cfg.decay_ms > 0 ? clamp(cfg.decay_ms / 1000, MIN_FADE_S, KEEP_S) : null;
  let backfilled = 0;
  db.transaction(() => {
    createCounter(guildId, name, by);
    updateCounter(guildId, name, decay ? { fade: 'window', window_s: decay, after_last: 'stop' } : { fade: 'never', after_last: 'stop' });
    const c = getCounter(guildId, name);
    const add = db.prepare('INSERT INTO punish_steps (guild_id, counter_id, points, actions) VALUES (?, ?, ?, ?) ON CONFLICT(counter_id, points) DO UPDATE SET actions = excluded.actions');
    for (const s of steps) add.run(guildId, c.id, s.points, JSON.stringify([s.action]));
    db.prepare("INSERT INTO punish_sources (guild_id, source, counter_id, weight, mode) VALUES (?, 'warnings', ?, 1, 'escalate')").run(guildId, c.id);
    backfilled = db.prepare(`INSERT INTO punish_offences (guild_id, user_id, counter_id, source, points, reason, at, by_id)
      SELECT guild_id, user_id, ?, 'warnings', 1, reason, created_at, executor_id FROM warnings
      WHERE guild_id = ? AND active = 1 AND (expires_at IS NULL OR expires_at > unixepoch()) AND created_at > unixepoch() - ?`)
      .run(c.id, guildId, KEEP_S).changes;
  })();
  return { counter: getCounter(guildId, name), steps: steps.length, backfilled, fade: decay ? 'window' : 'never' };
}

async function dmProgress(client, counter, userId, points, firedStep) {
  const next = listSteps(counter.id).find(s => s.points > points);
  const nextText = next ? ` At ${next.points}: ${next.actions.map(describeAction).join(', ')}.` : '';
  await dm(client, userId, `An offence was added to your record on **${counter.name}**. You're at **${points}** point${points === 1 ? '' : 's'}.${firedStep ? '' : nextText}`);
}

async function logOffence(client, counter, { userId, source, pts, after, step, done, test, reason }) {
  if (!counter.log_channel_id) return;
  const src = source === 'strike' ? 'b!strike' : (sourceById(source)?.label ?? source);
  const lines = [`${test ? '🧪 **Test:** ' : ''}**${counter.name}**: <@${userId}> +${pts} from ${src} (now ${after})${reason ? `\n-# ${String(reason).slice(0, 200)}` : ''}`];
  if (step) lines.push(`Step at ${step.points}:${done.map(d => `\n- ${d}`).join('')}`);
  await client.rest.post(`/channels/${counter.log_channel_id}/messages`, {
    body: { content: lines.join('\n').slice(0, 2000), allowed_mentions: { parse: [] } },
  }).catch(err => logger.warn(`[PUNISH] Log post failed in ${counter.log_channel_id}:`, err.message));
}

// ── Running a step ───────────────────────────────────────────
// Each action is a route (punishments/actions.js). Its needs run through
// the action checks first; a check that stops it skips that action with
// the reason, and the rest of the step carries on. In test mode the checks
// run without acting, so the log says what would happen or why it couldn't.
async function runStep(client, { guildId, userId, username, channelId, counter, step, points, reason, source, trace = [], dryRun = false }) {
  const ctx = {
    client, guildId: String(guildId), userId: String(userId), channelId, counter, step, points, reason, source, trace, dryRun,
    user: { id: userId, username: username ?? userId },
    label: `Punishments (${counter.name})`,
    why: `${counter.name} reached ${points} point${points === 1 ? '' : 's'}${reason ? `: ${reason}` : ''}`,
    vars: { counter: counter.name, points, reason, step: step.points },
    state: {}, // lookups shared by the step's actions (member, Bloo's roles)
  };
  const done = [];
  let removed = false;
  const actions = [...step.actions].sort((a, b) => (ORDER[a.type] ?? 5) - (ORDER[b.type] ?? 5));

  for (const a of actions) {
    const route = ACTION_ROUTES[a.type];
    if (!route) { done.push(`⚠️ Skipped ${a.type}: Bloo doesn't know that action`); continue; }
    try {
      const actx = { ...ctx, action: a };
      actx.needs = route.needs(actx);
      const pass = await actionChecks.run(actx);
      if (!pass.ok) {
        done.push(`${dryRun ? 'Would skip' : '⚠️ Skipped'} ${describeAction(a)}: ${pass.why}`);
        if (!dryRun) logger.warn(`[PUNISH] ${a.type} skipped for ${userId} in ${guildId}: ${pass.why}`);
        continue;
      }
      if (dryRun) { done.push(`Would: ${describeAction(a)}`); continue; }
      const out = await route.run(actx);
      done.push(out.line);
      if (out.removed) {
        removed = true;
        ctx.state.memberGone = true;
        ctx.state.member = null;
      }
    } catch (err) {
      done.push(`⚠️ ${describeAction(a)} failed: ${err.message}`);
      logger.warn(`[PUNISH] ${a.type} failed for ${userId} in ${guildId}:`, err.message);
    }
  }
  return { done, removed };
}

// ── Offence records ──────────────────────────────────────────
export function listOffences(guildId, userId, { counterId = null, limit = 20 } = {}) {
  return db.prepare(`SELECT o.*, c.name AS counter_name FROM punish_offences o LEFT JOIN punish_counters c ON c.id = o.counter_id
                     WHERE o.guild_id = ? AND o.user_id = ? ${counterId ? 'AND o.counter_id = ?' : ''} AND o.at > unixepoch() - ?
                     ORDER BY o.at DESC, o.id DESC LIMIT ?`)
    .all(...[guildId, userId, ...(counterId ? [counterId] : []), KEEP_S, Math.min(Math.max(limit, 1), 50)]);
}
// Takes an offence off a member's count. Doesn't undo a punishment already given.
export function removeOffence(guildId, offenceId, by) {
  return db.prepare('UPDATE punish_offences SET removed_by = ?, removed_at = unixepoch() WHERE id = ? AND guild_id = ? AND removed_at IS NULL')
    .run(by, Number(offenceId), guildId).changes > 0;
}

// Offences queued by the dashboard (its warns, mutes and kicks). Run by the
// poller; exported for tests.
export async function processPunishQueue(client) {
  const queued = db.prepare('SELECT * FROM punish_queue ORDER BY id LIMIT 50').all();
  for (const o of queued) {
    db.prepare('DELETE FROM punish_queue WHERE id = ?').run(o.id);
    if (now() - o.at > 3600) continue; // stale (bot was down): don't punish an hour late
    await reportOffence(client, { guildId: o.guild_id, userId: o.user_id, username: o.username, source: o.source, reason: o.reason, by: o.by_id, manual: true })
      .catch(err => logger.warn('[PUNISH] Queued offence failed:', err.message));
  }
  return queued.length;
}

// ── Poller: timed roles, ban holds, queue, log pruning ───────
let timer = null, lastPrune = 0;
export function startPunishmentPoller(client) {
  if (timer) return;
  const tick = async () => {
    const rows = db.prepare('SELECT * FROM punish_timed').all();
    if (rows.length) {
      const { getApproval } = await import('./banSystem.js');
      for (const r of rows) {
        const done = () => db.prepare('DELETE FROM punish_timed WHERE id = ?').run(r.id);
        try {
          if (r.kind === 'role') {
            if (r.ends_at > now()) continue;
            done();
            await client.rest.delete(`/guilds/${r.guild_id}/members/${r.user_id}/roles/${r.role_id}`).catch(() => {});
          } else if (r.kind === 'hold') {
            if (r.ends_at <= now()) { done(); continue; }  // the timeout ended by itself
            const status = getApproval(r.approval_id)?.status ?? 'cancelled';
            if (status === 'pending') continue;
            done();
            // Denied, expired or cancelled: lift the holding timeout.
            if (status !== 'approved') {
              await client.rest.patch(`/guilds/${r.guild_id}/members/${r.user_id}`, { body: { communication_disabled_until: null } }).catch(() => {});
            }
          }
        } catch (err) { logger.warn('[PUNISH] Timed item failed:', err.message); }
      }
    }
    await processPunishQueue(client);
    if (Date.now() - lastPrune > 3600_000) {
      lastPrune = Date.now();
      db.prepare('DELETE FROM punish_offences WHERE at < unixepoch() - ?').run(KEEP_S);
    }
  };
  tick().catch(() => {});
  timer = setInterval(() => tick().catch(err => logger.warn('[PUNISH] Poller tick failed:', err.message)), 30_000);
  timer.unref?.();
}
