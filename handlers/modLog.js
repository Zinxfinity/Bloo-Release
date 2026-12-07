import db from '../db.js';
import logger from '../utils/logger.js';
import { Embed, COLORS } from '../config/embeds.js';
import { getModlogChannel, setModlogChannel } from './guildSettings.js';
import { handle as guardHandle, clear as guardClear } from './permissionGuard.js';
import { describeUser } from './messageLogger.js';

// ─── Schema ───────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS modlog_cases (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    case_number INTEGER NOT NULL,
    action      TEXT    NOT NULL,
    target_id   TEXT    NOT NULL,
    executor_id TEXT    NOT NULL,
    reason      TEXT,
    extra        TEXT,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (guild_id, case_number)
  );

  CREATE TABLE IF NOT EXISTS modlog_config (
    guild_id          TEXT PRIMARY KEY,
    log_joins         INTEGER NOT NULL DEFAULT 0,
    log_leaves        INTEGER NOT NULL DEFAULT 0,
    log_bans          INTEGER NOT NULL DEFAULT 0,
    log_kicks         INTEGER NOT NULL DEFAULT 0,
    log_mutes         INTEGER NOT NULL DEFAULT 0,
    log_warns         INTEGER NOT NULL DEFAULT 0,
    log_role_changes  INTEGER NOT NULL DEFAULT 0,
    log_nick_changes  INTEGER NOT NULL DEFAULT 0,
    log_msg_delete    INTEGER NOT NULL DEFAULT 0,
    log_msg_edit      INTEGER NOT NULL DEFAULT 0
  );
`);

// ─── Schema migrations, run before ANY db.prepare() call ────────────────────
for (const col of [
  `ALTER TABLE modlog_cases ADD COLUMN case_number INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE modlog_cases ADD COLUMN extra TEXT`,
  // 'detailed' (default, a card per case) or 'minimal' (one line per case).
  `ALTER TABLE modlog_config ADD COLUMN log_style TEXT NOT NULL DEFAULT 'detailed'`,
  // Voice channel joins, leaves and moves (handlers/activityLog.js logVoiceState).
  `ALTER TABLE modlog_config ADD COLUMN log_voice INTEGER NOT NULL DEFAULT 0`,
]) { try { db.exec(col); } catch { /* already exists */ } }

// ─── Prepared statements ──────────────────────────────────────────────────────
const stmts = {
  nextCase: db.prepare(`
    SELECT COALESCE(MAX(case_number), 0) + 1 AS next
    FROM modlog_cases WHERE guild_id = ?
  `),
  // created_at supplied explicitly rather than relying on the table's
  // DEFAULT (unixepoch()) clause, a live production modlog_cases table can
  // predate this file (CREATE TABLE IF NOT EXISTS never touches an already-
  // existing table) and have created_at as NOT NULL with no usable default,
  // confirmed via a real crash: NOT NULL constraint failed: modlog_cases.created_at.
  insertCase: db.prepare(`
    INSERT INTO modlog_cases (guild_id, case_number, action, target_id, executor_id, reason, extra, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
  `),
  getCase: db.prepare(`
    SELECT * FROM modlog_cases WHERE guild_id = ? AND case_number = ?
  `),
  listCases: db.prepare(`
    SELECT * FROM modlog_cases WHERE guild_id = ? AND target_id = ?
    ORDER BY case_number DESC LIMIT 20
  `),
  getConfig: db.prepare(`
    SELECT * FROM modlog_config WHERE guild_id = ?
  `),
  ensureConfig: db.prepare(`
    INSERT OR IGNORE INTO modlog_config (guild_id) VALUES (?)
  `),
};

// ─── Per-channel send queue ───────────────────────────────────────────────────
// Chains promises per channel so concurrent events don't race.
const sendQueues = new Map(); // Map<channelId, Promise>

function queueSend(channelId, fn) {
  const prev = sendQueues.get(channelId) ?? Promise.resolve();
  const next  = prev.then(fn).catch(() => {}); // individual failures don't break the chain
  sendQueues.set(channelId, next);
  // Prevent memory leak, clear resolved chain periodically
  next.finally(() => {
    if (sendQueues.get(channelId) === next) sendQueues.delete(channelId);
  });
  return next;
}

// ─── Retry send with exponential backoff ──────────────────────────────────────
const RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000];

async function sendWithRetry(client, channelId, payload) {
  for (let i = 0; i < RETRY_DELAYS.length; i++) {
    try {
      // Raw REST, not client.channels.fetch() + channel.send(): confirmed
      // in production that pattern fails with "channel.send is not a
      // function" for at least one channel type on v2.0.1's SDK.
      return await client.rest.post(`/channels/${channelId}/messages`, { body: payload });
    } catch (err) {
      const isTimeout = err.message?.toLowerCase().includes('timeout')
                     || err.message?.toLowerCase().includes('gateway')
                     || err.code === 'ETIMEDOUT';
      if (!isTimeout || i === RETRY_DELAYS.length - 1) throw err;
      await new Promise(r => setTimeout(r, RETRY_DELAYS[i]));
    }
  }
}

// ─── Audit log executor fetch ─────────────────────────────────────────────────
const AUDIT_TRUST_WINDOW_MS = 15_000;
const AUDIT_RETRY_DELAYS    = [0, 1500, 3000];

async function fetchAuditExecutor(client, guildId, actionType, targetId) {
  for (const delay of AUDIT_RETRY_DELAYS) {
    if (delay) await new Promise(r => setTimeout(r, delay));
    try {
      const entries = await client.rest.get(
        `/guilds/${guildId}/audit-logs?action_type=${actionType}&limit=5`
      );
      const logs = entries?.audit_log_entries ?? entries?.entries ?? [];
      const now  = Date.now();

      for (const entry of logs) {
        if (entry.target_id !== targetId) continue;
        const ts = snowflakeToMs(entry.id);
        if (now - ts <= AUDIT_TRUST_WINDOW_MS) {
          return entry.user_id ?? null;
        }
      }
    } catch { /* audit log fetch is best-effort */ }
  }
  return null;
}

function snowflakeToMs(id) {
  return Number(BigInt(id) >> 22n) + 1420070400000;
}

// ─── Code-block sanitising ─────────────────────────────────────────────────────
// Reason text is free-form user input and gets wrapped in a code block below.
// A reason containing its own ``` would otherwise close the fence early and
// let the rest of the string render as unformatted embed content (or open a
// new fence), breaking the modlog's layout. Splitting every backtick with a
// zero-width space defuses any run of backticks structurally while staying
// visually identical, since the zero-width space doesn't render.
// Written via fromCharCode rather than a literal character in this file,
// an invisible U+200B pasted directly into source is impossible to verify
// by reading the code and fragile against tools that strip invisible chars.
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
function sanitizeForCodeBlock(text) {
  if (!text) return text;
  return String(text).replace(/`/g, '`' + ZERO_WIDTH_SPACE);
}

// ─── Mention sanitizing ───────────────────────────────────────────────────────
// Modlog fields must never contain a live user/role/channel mention, even a
// channel one (embeds render all three as the same special mention-styled
// text, not plain text, which reads as "tagging" regardless of whether it
// actually pings anyone). Every field that isn't free-form reason text (which
// stays inside a code block and can't render a mention anyway) gets passed
// through this before the embed is built, so no caller, current or future,
// has to remember to pre-format its own tags correctly.
const MENTION_RE = /<(@&|@!?|#)(\d+)>/g;

// Bare display name only (no id suffix), or null if unresolvable. `kind` is
// '@&' for a role, '#' for a channel, anything else ('@' or '@!') for a user.
async function fetchMentionName(client, guildId, kind, id, cache) {
  const cacheKey = `${kind === '#' ? '#' : kind === '@&' ? '@&' : '@'}:${id}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  let name = null;
  try {
    if (kind === '#') {
      const ch = await client.channels.fetch(id).catch(() => null);
      name = ch?.name ? `#${ch.name}` : null;
    } else if (kind === '@&') {
      const roles = await client.rest.get(`/guilds/${guildId}/roles`).catch(() => []);
      name = (Array.isArray(roles) ? roles.find(r => r.id === id) : null)?.name ?? null;
    } else {
      const user = await client.rest.get(`/users/${id}`).catch(() => null);
      name = user?.username ?? null;
    }
  } catch { /* leave unresolved, cached as null so callers fall back to the id */ }

  cache.set(cacheKey, name);
  return name;
}

// Replaces every mention inside a string with "Name (`id`)", used for
// extraFields values that may run several mentions together (e.g. a
// space-separated list of role mentions). Safe on plain text with no
// mentions (returned unchanged) or non-string values (passed through as-is).
async function stripMentionsInline(client, guildId, text, cache) {
  if (typeof text !== 'string' || !text.includes('<')) return text;
  const matches = [...text.matchAll(MENTION_RE)];
  if (!matches.length) return text;

  let result = text;
  for (const [full, kind, id] of matches) {
    const name = await fetchMentionName(client, guildId, kind, id, cache);
    result = result.split(full).join(name ? `${name} (\`${id}\`)` : `\`${id}\``);
  }
  return result;
}

// Target/Executor: resolves to a bare display name (no id suffix, the caller
// wraps it in "name (`id`)" itself exactly once). Handles a caller passing a
// clean plain name already (used as-is), a caller passing a single raw
// mention instead of a name (unwrapped to just its resolved name, so the
// id doesn't end up doubled), or a caller passing nothing at all (falls back
// to a live user lookup so this never renders the literal string
// "undefined").
async function resolveDisplayName(client, guildId, id, rawTag, cache) {
  if (typeof rawTag === 'string' && rawTag.trim()) {
    // Some callers (sendModLog's shim already does this itself, but a
    // direct logAction() caller might not) pass an already-suffixed tag
    // like "<@&123> (`123`)" or "Name (`123`)". Strip that trailing suffix
    // first so it isn't left dangling in front of the outer field
    // template's own "(`id`)", and so the bare-mention check below actually
    // matches.
    rawTag = stripIdSuffix(rawTag.trim(), id);
    const soleMention = rawTag.trim().match(/^<(@&|@!?|#)(\d+)>$/);
    if (soleMention) {
      const name = await fetchMentionName(client, guildId, soleMention[1], soleMention[2], cache);
      return name ?? id;
    }
    // Not a bare mention. Shouldn't normally happen for target/executor, but
    // strip defensively in case one is embedded mid-string.
    return stripMentionsInline(client, guildId, rawTag, cache);
  }
  const name = await fetchMentionName(client, guildId, '@', id, cache);
  return name ?? id;
}

// ─── Action → color map ───────────────────────────────────────────────────────
const ACTION_COLORS = {
  ban:           COLORS.DANGER,
  unban:         COLORS.SUCCESS,
  kick:          COLORS.WARNING,
  mute:          COLORS.WARNING,
  unmute:        COLORS.SUCCESS,
  tempban:       COLORS.DANGER,
  warn:          COLORS.WARNING,
  'warn-remove': COLORS.INFO,
  softban:       COLORS.DANGER,
  hardban:       COLORS.DANGER,
  timeout:       COLORS.WARNING,
  'timeout-remove': COLORS.SUCCESS,
  'role-add':    COLORS.INFO,
  'role-remove': COLORS.INFO,
  'nick-change': COLORS.INFO,
  'msg-delete':  COLORS.MUTED,
  'msg-edit':    COLORS.MUTED,
  join:          COLORS.SUCCESS,
  leave:         COLORS.MUTED,
  massban:       COLORS.DANGER,
  note:          COLORS.INFO,
};

// ─── Per-case-type rules ──────────────────────────────────────────────────────
// Servers shape the case log per type of case (b!modlog action, and the
// dashboard's Mod Logs page): turn its posts off, send them to their own
// channel, give them a colour, write their own title, text and footer with
// placeholders, and choose who is pinged. A case is always recorded
// (b!history, the dashboard) whatever these say; they only change the post.
// 'other' covers every free-text case label ("Role Rule Added", "XP Changed").
//
// Pings: a case post notifies nobody unless the server set a ping for that
// type. Whatever a layout or a reason contains (@everyone, @here, a role or
// member mention), it is shown but never notifies; see buildCasePayload().
db.exec(`CREATE TABLE IF NOT EXISTS modlog_action_rules (
  guild_id     TEXT NOT NULL,
  action       TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1,
  channel_id   TEXT,
  color        INTEGER,
  ping_role_id TEXT,
  PRIMARY KEY (guild_id, action)
)`);
for (const col of [
  'title_tpl TEXT', 'body_tpl TEXT', 'footer_tpl TEXT',
  'show_fields INTEGER NOT NULL DEFAULT 1',
  "style TEXT NOT NULL DEFAULT 'default'",
]) { try { db.exec(`ALTER TABLE modlog_action_rules ADD COLUMN ${col}`); } catch { /* already there */ } }

export const CASE_ACTIONS = ['ban', 'tempban', 'softban', 'hardban', 'massban', 'unban', 'kick', 'warn', 'warn-remove', 'timeout', 'timeout-remove', 'mute', 'unmute', 'note', 'other'];
const CASE_ACTION_SET = new Set(CASE_ACTIONS);
export const caseActionKey = action => (CASE_ACTION_SET.has(String(action)) ? String(action) : 'other');
export const caseActionLabel = key => (key === 'other' ? 'Other' : key.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()));
export class ModlogRuleError extends Error {}

// What a layout's title, text and footer can use.
export const CASE_PLACEHOLDERS = [
  ['{action}', 'The type of case, like Ban or Warn'],
  ['{case}', 'The case number'],
  ['{target}', 'Who it was done to, as username#0000'],
  ['{target_id}', 'Their user ID'],
  ['{target_mention}', 'A mention of them. It never notifies them'],
  ['{moderator}', 'Who did it, as username#0000'],
  ['{moderator_id}', 'Their user ID'],
  ['{moderator_mention}', 'A mention of them. It never notifies them'],
  ['{reason}', 'The reason given'],
  ['{details}', 'Anything extra the case carries, like a duration'],
  ['{time}', 'When it happened'],
  ['{server}', "The server's name"],
];
export const LAYOUT_LIMITS = { title: 256, body: 1500, footer: 200 };
export const CASE_STYLES = ['default', 'detailed', 'minimal'];

const RULE_COLS = 'enabled, channel_id, color, ping_role_id, title_tpl, body_tpl, footer_tpl, show_fields, style';
const ruleQ = {
  get:    db.prepare(`SELECT ${RULE_COLS} FROM modlog_action_rules WHERE guild_id = ? AND action = ?`),
  all:    db.prepare(`SELECT action, ${RULE_COLS} FROM modlog_action_rules WHERE guild_id = ?`),
  ensure: db.prepare('INSERT OR IGNORE INTO modlog_action_rules (guild_id, action) VALUES (?, ?)'),
  remove: db.prepare('DELETE FROM modlog_action_rules WHERE guild_id = ? AND action = ?'),
  tidy:   db.prepare(`DELETE FROM modlog_action_rules WHERE guild_id = ? AND action = ? AND enabled = 1 AND channel_id IS NULL AND color IS NULL
                      AND ping_role_id IS NULL AND title_tpl IS NULL AND body_tpl IS NULL AND footer_tpl IS NULL AND show_fields = 1 AND style = 'default'`),
};
const NO_RULE = { enabled: 1, channel_id: null, color: null, ping_role_id: null, title_tpl: null, body_tpl: null, footer_tpl: null, show_fields: 1, style: 'default' };

// The rule for one case type (defaults when the server hasn't set one).
export function getActionRule(guildId, action) {
  return ruleQ.get.get(guildId, caseActionKey(action)) ?? NO_RULE;
}

// Every case type with its rule, in display order, for lists and the dashboard.
// ping is null, 'everyone', 'here' or a role ID.
export function getActionRules(guildId) {
  const saved = new Map(ruleQ.all.all(guildId).map(r => [r.action, r]));
  return CASE_ACTIONS.map(action => {
    const r = saved.get(action) ?? NO_RULE;
    return {
      action, label: caseActionLabel(action),
      enabled: !!r.enabled, channelId: r.channel_id ?? null,
      color: r.color ?? null, defaultColor: ACTION_COLORS[action] ?? COLORS.INFO,
      ping: r.ping_role_id ?? null,
      title: r.title_tpl ?? null, body: r.body_tpl ?? null, footer: r.footer_tpl ?? null,
      showFields: r.show_fields !== 0, style: r.style ?? 'default',
      custom: saved.has(action),
    };
  });
}

const cleanText = (v, max, what) => {
  if (v === null) return null;
  const t = String(v).replace(/\r\n/g, '\n').trim();
  if (!t) return null;
  if (t.length > max) throw new ModlogRuleError(`The ${what} can be up to ${max} characters.`);
  return t;
};

// patch: any of { enabled, channelId, color, ping, title, body, footer,
// showFields, style }. null clears a value. ping is 'everyone', 'here', a
// role ID or null. Callers check the channel and role belong to the server,
// and that whoever asks for an @everyone or @here ping may use one
// (canPingEveryone); this checks shape.
export function setActionRule(guildId, action, patch = {}) {
  if (!CASE_ACTION_SET.has(action)) throw new ModlogRuleError(`Unknown case type. Use one of: ${CASE_ACTIONS.join(', ')}.`);
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  if (patch.enabled !== undefined) set('enabled', patch.enabled ? 1 : 0);
  if (patch.channelId !== undefined) {
    if (patch.channelId !== null && !/^\d{15,22}$/.test(String(patch.channelId))) throw new ModlogRuleError('That isn\'t a channel.');
    set('channel_id', patch.channelId === null ? null : String(patch.channelId));
  }
  if (patch.color !== undefined) {
    const c = patch.color === null ? null : Number(patch.color);
    if (c !== null && !(Number.isInteger(c) && c >= 0 && c <= 0xFFFFFF)) throw new ModlogRuleError('The colour must be a hex code like #ff8800.');
    set('color', c);
  }
  const ping = patch.ping !== undefined ? patch.ping : patch.pingRoleId;
  if (ping !== undefined) {
    const p = ping === null ? null : String(ping).toLowerCase().replace(/^@/, '');
    if (p !== null && p !== 'everyone' && p !== 'here' && !/^\d{15,22}$/.test(p)) throw new ModlogRuleError('Ping a role, everyone, here, or nobody.');
    // The server's own ID is the @everyone role: store it as what it is.
    set('ping_role_id', p === String(guildId) ? 'everyone' : p);
  }
  if (patch.title !== undefined) set('title_tpl', cleanText(patch.title, LAYOUT_LIMITS.title, 'title'));
  if (patch.body !== undefined) set('body_tpl', cleanText(patch.body, LAYOUT_LIMITS.body, 'text'));
  if (patch.footer !== undefined) set('footer_tpl', cleanText(patch.footer, LAYOUT_LIMITS.footer, 'footer'));
  if (patch.showFields !== undefined) set('show_fields', patch.showFields ? 1 : 0);
  if (patch.style !== undefined) {
    if (!CASE_STYLES.includes(patch.style)) throw new ModlogRuleError('The style is default, detailed or minimal.');
    set('style', patch.style);
  }
  if (!sets.length) return getActionRule(guildId, action);
  // Hiding the standard fields with no text of its own would post an empty card.
  const cur = ruleQ.get.get(guildId, action) ?? NO_RULE;
  const nextBody = patch.body !== undefined ? cleanText(patch.body, LAYOUT_LIMITS.body, 'text') : cur.body_tpl;
  const nextShow = patch.showFields !== undefined ? !!patch.showFields : cur.show_fields !== 0;
  if (!nextShow && !nextBody) throw new ModlogRuleError('Write the case text first, then hide the standard fields. Otherwise the post would be empty.');
  ruleQ.ensure.run(guildId, action);
  db.prepare(`UPDATE modlog_action_rules SET ${sets.join(', ')} WHERE guild_id = ? AND action = ?`).run(...vals, guildId, action);
  ruleQ.tidy.run(guildId, action); // back to all defaults: no row needed
  return getActionRule(guildId, action);
}

export function resetActionRule(guildId, action) {
  if (action === 'all') return db.prepare('DELETE FROM modlog_action_rules WHERE guild_id = ?').run(guildId).changes;
  if (!CASE_ACTION_SET.has(action)) throw new ModlogRuleError(`Unknown case type. Use one of: ${CASE_ACTIONS.join(', ')}.`);
  return ruleQ.remove.run(guildId, action).changes;
}

// "#ff8800" or "ff8800" to a number, or null if it isn't a hex colour.
export function parseHexColor(text) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(text ?? '').trim());
  return m ? parseInt(m[1], 16) : null;
}

// May this person make Bloo ping @everyone or @here? Only if they could do it
// themselves: Mention Everyone or Administrator on Fluxer, the server owner,
// or a bot owner. Otherwise a moderator could use the case log to ping
// everyone through Bloo.
export async function canPingEveryone(client, guildId, userId) {
  try {
    const { isRealOwner, isBotOwner } = await import('./staffSystem.js');
    if (isBotOwner(userId) || await isRealOwner(guildId, userId)) return true;
    const { hasPermissionLive } = await import('./commandPermissions.js');
    const { Permissions } = await import('../config/guildPermissions.js');
    return await hasPermissionLive(client, guildId, userId, Permissions.MENTION_EVERYONE);
  } catch { return false; }
}

// ─── Building a case post ─────────────────────────────────────────────────────
// @everyone and @here written in a layout or a reason are shown, never sent
// as a ping: a zero-width space after the @ stops Fluxer reading them.
const defuse = t => String(t ?? '').replace(/@(everyone|here)/gi, '@\u200b$1');

function casePing(value, guildId) {
  const v = String(value ?? '');
  if (v === 'everyone' || v === 'here') return { text: `@${v}`, allowed: { parse: ['everyone'] } };
  if (/^\d{15,22}$/.test(v) && v !== String(guildId)) return { text: `<@&${v}>`, allowed: { roles: [v] } };
  return null;
}

// d: { action, caseNumber, targetId, targetLabel, executorId, executorLabel,
//      reason, extraFields, color, style (the server's), serverName, at }
// Returns the message to post. allowed_mentions is always set, and only ever
// allows the ping the server chose for this case type; with no ping chosen
// nothing in the post can notify anyone.
export function buildCasePayload(rule, guildId, d) {
  rule = rule ?? NO_RULE;
  const action = String(d.action ?? '');
  const label  = action.replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  const flat   = t => String(t ?? '').replace(/```/g, '').replace(/\s+/g, ' ').trim();
  const reason = d.reason || 'No reason provided.';
  const extras = d.extraFields ?? [];
  const details = extras.map(x => `${flat(x.name)}: ${flat(x.value)}`).join(' · ');
  const at = d.at ?? Date.now();
  const isId = id => /^\d{15,22}$/.test(String(id ?? ''));
  const vars = {
    action: label, case: String(d.caseNumber ?? ''),
    target: d.targetLabel ?? '', target_id: String(d.targetId ?? ''),
    target_mention: isId(d.targetId) ? `<@${d.targetId}>` : (d.targetLabel ?? ''),
    moderator: d.executorLabel ?? '', moderator_id: String(d.executorId ?? ''),
    moderator_mention: isId(d.executorId) ? `<@${d.executorId}>` : (d.executorLabel ?? ''),
    reason: String(reason).replace(/```/g, '').trim(), details,
    time: `<t:${Math.floor(at / 1000)}:f>`, server: d.serverName ?? '',
  };
  // Titles and footers can't show mentions or timestamps, so they get names.
  const plain = { ...vars, target_mention: vars.target, moderator_mention: vars.moderator, time: new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' };
  const fill = (t, v = vars) => String(t).replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k] ?? '') : m));

  const ping  = casePing(rule.ping_role_id, guildId);
  const allowed_mentions = ping?.allowed ?? { parse: [] };
  const style = rule.style === 'detailed' || rule.style === 'minimal' ? rule.style : (d.style === 'minimal' ? 'minimal' : 'detailed');

  if (style === 'minimal') {
    const line = rule.body_tpl
      ? fill(rule.body_tpl)
      : `**${label}** #${d.caseNumber} · ${vars.target} (\`${vars.target_id}\`) by ${vars.moderator} (\`${vars.moderator_id}\`) · ${flat(reason)}${details ? ` · ${details}` : ''}`;
    return { content: ((ping ? `${ping.text} ` : '') + defuse(line)).slice(0, 2000), allowed_mentions };
  }

  const embed = {
    color: rule.color ?? d.color ?? ACTION_COLORS[action] ?? COLORS.INFO,
    title: (rule.title_tpl ? fill(rule.title_tpl, plain) : `${label}, Case #${d.caseNumber}`).slice(0, 256),
    timestamp: new Date(at).toISOString(),
  };
  if (rule.body_tpl) embed.description = fill(rule.body_tpl).slice(0, 4000);
  if (rule.footer_tpl) embed.footer = { text: fill(rule.footer_tpl, plain).slice(0, 500) };
  if (rule.show_fields !== 0 || !rule.body_tpl) {
    embed.fields = [
      { name: 'Target',   value: `${vars.target} (\`${vars.target_id}\`)`,       inline: true },
      { name: 'Executor', value: `${vars.moderator} (\`${vars.moderator_id}\`)`, inline: true },
      { name: 'Reason',   value: '```\n' + sanitizeForCodeBlock(reason) + '\n```', inline: false },
      ...extras,
    ].slice(0, 25);
  }
  return { ...(ping ? { content: ping.text } : {}), allowed_mentions, embeds: [embed] };
}

// What a case of this type would look like with made-up people, for
// b!modlog action <type> preview and the dashboard. `draft` previews
// settings that aren't saved yet. Nothing in a preview can notify anyone.
export function previewCasePayload(guildId, action, { draft = null, serverName = 'Your server' } = {}) {
  if (!CASE_ACTION_SET.has(action)) throw new ModlogRuleError(`Unknown case type. Use one of: ${CASE_ACTIONS.join(', ')}.`);
  const saved = getActionRule(guildId, action);
  const rule = draft ? {
    ...saved,
    ...(draft.color !== undefined ? { color: draft.color } : {}),
    ...(draft.ping !== undefined ? { ping_role_id: draft.ping } : {}),
    ...(draft.title !== undefined ? { title_tpl: draft.title || null } : {}),
    ...(draft.body !== undefined ? { body_tpl: draft.body || null } : {}),
    ...(draft.footer !== undefined ? { footer_tpl: draft.footer || null } : {}),
    ...(draft.showFields !== undefined ? { show_fields: draft.showFields ? 1 : 0 } : {}),
    ...(draft.style !== undefined ? { style: draft.style } : {}),
  } : saved;
  const payload = buildCasePayload(rule, guildId, {
    action: action === 'other' ? 'Role Rule Added' : action, caseNumber: 128,
    targetId: '1100000000000000001', targetLabel: 'rowdy_member#0420',
    executorId: '1100000000000000002', executorLabel: 'helpful_mod#1337',
    reason: 'Spamming invite links after two warnings.',
    extraFields: ['tempban', 'timeout', 'mute'].includes(action) ? [{ name: 'Duration', value: '7 days', inline: true }] : [],
    style: getModlogConfig(guildId)?.log_style ?? 'detailed', serverName,
  });
  return { ...payload, content: payload.content ? defuse(payload.content) : undefined, allowed_mentions: { parse: [] } };
}

// ─── logAction ────────────────────────────────────────────────────────────────
/**
 * Record a mod action and post it to the guild's modlog channel.
 *
 * @param {object} opts
 * @param {import('@fluxerjs/core').Client} opts.client
 * @param {string}  opts.guildId
 * @param {string}  opts.action      , e.g. 'ban', 'kick', 'warn'
 * @param {string}  opts.targetId    , user being acted on
 * @param {string}  opts.targetTag   , display string for target
 * @param {string}  opts.executorId  , who did it
 * @param {string}  opts.executorTag , display string for executor
 * @param {string}  [opts.reason]
 * @param {string}  [opts.extra]     , JSON string for additional data
 * @param {object}  [opts.extraFields], additional embed fields { name, value, inline? }[]
 */

// Exported so callers that can't use the full logAction() (no live bot
// `client` to fetch/post the embed with, e.g. the dashboard process) can
// still record a case with a correctly-computed case_number instead of
// reimplementing this insert. Every case-recording call site, bot or
// dashboard, must go through this, guild_id+case_number is UNIQUE, a
// caller that guesses (or omits) case_number will throw on that guild's
// second case, not its first, since a stale/legacy row often already
// occupies case_number 0 or 1.
// Canonical action names. Commands and the dashboard used different labels
// for the same thing ('Member Banned' vs 'ban', 'TIMEOUT' vs 'Member Timed
// Out'), so filtering the dashboard modlog by "ban" missed half the bans.
const ACTION_ALIASES = {
  'member banned': 'ban', 'ban approved': 'ban', 'banned': 'ban',
  'member unbanned': 'unban',
  'member kicked': 'kick', 'kicked': 'kick',
  'warning issued': 'warn', 'warning': 'warn',
  'member timed out': 'timeout', 'timeout applied': 'timeout',
  'timeout removed': 'timeout-remove', 'timeout_remove': 'timeout-remove',
  'temp ban': 'tempban', 'temp-ban': 'tempban',
  'mass ban': 'massban',
};
export function normalizeAction(action) {
  const key = String(action ?? '').trim().toLowerCase();
  if (ACTION_ALIASES[key]) return ACTION_ALIASES[key];
  if (key in ACTION_COLORS || key === 'note' || key === 'massban') return key;
  return String(action ?? ''); // free-text labels (e.g. "Role Rule Added") stay as written
}

// One-time: rewrite existing rows to the canonical names. The WHERE makes it
// idempotent, a second run matches nothing.
try {
  const update = db.prepare('UPDATE modlog_cases SET action = ? WHERE lower(action) = ?');
  db.transaction(() => {
    for (const [from, to] of Object.entries(ACTION_ALIASES)) update.run(to, from);
    for (const k of [...Object.keys(ACTION_COLORS), 'note']) update.run(k, k);
  })();
} catch { /* modlog_cases not created yet */ }

export function recordCase(guildId, action, targetId, executorId, reason, extra) {
  action = normalizeAction(action);
  const { next: caseNumber } = stmts.nextCase.get(guildId);
  // extra is stored as a JSON string (column doc says so). better-sqlite3
  // treats a bare array as the *last* positional bind argument as shorthand
  // for "the remaining parameters as a batch", not as a literal value, an
  // empty array there silently contributes zero bound values, one short of
  // what the SQL needs, throwing "Too few parameter values were provided".
  // Stringify first so it's always a plain bindable value (or null).
  const extraValue = extra == null
    ? null
    : (typeof extra === 'string' ? extra : JSON.stringify(extra));
  stmts.insertCase.run(
    guildId, caseNumber, action,
    targetId, executorId,
    reason ?? null,
    extraValue,
  );
  return caseNumber;
}

export async function logAction({
  client,
  guildId,
  action,
  targetId,
  targetTag,
  executorId,
  executorTag,
  reason,
  extra,
  extraFields = [],
  color,
}) {
  action = normalizeAction(action);
  const caseNumber = recordCase(guildId, action, targetId, executorId, reason, extra);

  // Watched users: alert on any moderation action against them (this used to
  // fire only from !stripranks). Best-effort, never blocks the case post.
  if (client && targetId && /^\d{15,22}$/.test(String(targetId))) {
    import('./watchlist.js')
      .then(m => m.alertWatchlist(client, guildId, targetId, action, reason))
      .catch(() => {});
  }

  // ── Resolve modlog channel ────────────────────────────────────────────────
  // The server's rule for this type of case: posts off, its own channel, a
  // colour, a role to ping. The case above is recorded either way.
  const ruleKey = caseActionKey(action);
  const rule    = getActionRule(guildId, action);
  if (!rule.enabled) return caseNumber;
  const ownChannel = !!rule.channel_id;
  const channelId  = rule.channel_id || getModlogChannel(guildId);
  if (!channelId) return caseNumber;
  // Three permission failures in a row switch off the channel that failed:
  // this type's own channel (it falls back to the case channel), or the
  // case channel itself.
  const guardScope = ownChannel ? `${guildId}:${ruleKey}` : guildId;
  const onDisable  = ownChannel
    ? () => { try { setActionRule(guildId, ruleKey, { channelId: null }); } catch { /* best effort */ } }
    : () => setModlogChannel(guildId, null);

  // ── Build the post ────────────────────────────────────────────────────────
  // Never tag the target or executor here: this posts to a shared channel,
  // and every mention type renders the same whether or not it pings. Names
  // are resolved here rather than trusted from the caller, so a command that
  // passes a raw mention (or nothing) still ends up with a clean name.
  const mentionCache = new Map();
  const resolvedTargetTag   = await resolveDisplayName(client, guildId, targetId, targetTag, mentionCache);
  const resolvedExecutorTag = await resolveDisplayName(client, guildId, executorId, executorTag, mentionCache);
  const cleanedExtraFields  = [];
  for (const f of extraFields) {
    cleanedExtraFields.push({
      ...f,
      name:  await stripMentionsInline(client, guildId, f.name, mentionCache),
      value: await stripMentionsInline(client, guildId, f.value, mentionCache),
    });
  }

  // People are shown as username#0000 (id), so a case still identifies them
  // after they rename. Roles, channels or unknown IDs keep the resolved name.
  const userLabel = async (id, fallback) => {
    if (!/^\d{15,25}$/.test(String(id ?? ''))) return fallback;
    const u = await describeUser(client, guildId, id).catch(() => null);
    return u && u.tag !== 'Unknown user' ? u.tag : fallback;
  };

  // The server's layout for this type (title, text, footer, colour, style,
  // ping), or the standard card or line. See buildCasePayload().
  const payload = buildCasePayload(rule, guildId, {
    action, caseNumber, reason, color,
    targetId, targetLabel: await userLabel(targetId, resolvedTargetTag),
    executorId, executorLabel: await userLabel(executorId, resolvedExecutorTag),
    extraFields: cleanedExtraFields,
    style: getModlogConfig(guildId)?.log_style ?? 'detailed',
    serverName: client?.guilds?.get?.(guildId)?.name ?? client?.guilds?.cache?.get?.(guildId)?.name ?? '',
  });

  // ── Queue send ────────────────────────────────────────────────────────────
  queueSend(channelId, () =>
    sendWithRetry(client, channelId, payload).then(() => {
      guardClear('MODLOG', guardScope);
    }).catch(err => {
      guardHandle('MODLOG', guardScope, channelId, err, onDisable);
      logger.warn(`[MODLOG] Failed to send case #${caseNumber} for guild ${guildId}:`, err.message);
    })
  );

  return caseNumber;
}

// ─── getCase ──────────────────────────────────────────────────────────────────
export function getCase(guildId, caseNumber) {
  return stmts.getCase.get(guildId, caseNumber) ?? null;
}

// ─── getCaseHistory ───────────────────────────────────────────────────────────
export function getCaseHistory(guildId, targetId) {
  return stmts.listCases.all(guildId, targetId);
}

// ─── getModlogConfig ──────────────────────────────────────────────────────────
export function getModlogConfig(guildId) {
  stmts.ensureConfig.run(guildId);
  return stmts.getConfig.get(guildId);
}

// ─── setModlogFlag ────────────────────────────────────────────────────────────
export function setModlogStyle(guildId, style) {
  if (!['detailed', 'minimal'].includes(style)) throw new Error('Log style must be detailed or minimal.');
  stmts.ensureConfig.run(guildId);
  db.prepare('UPDATE modlog_config SET log_style = ? WHERE guild_id = ?').run(style, guildId);
}

const VALID_FLAGS = new Set([
  'log_joins', 'log_leaves', 'log_bans', 'log_kicks',
  'log_mutes', 'log_warns', 'log_role_changes',
  'log_nick_changes', 'log_msg_delete', 'log_msg_edit', 'log_voice',
]);

export function setModlogFlag(guildId, flag, value) {
  if (!VALID_FLAGS.has(flag)) throw new Error(`Unknown modlog flag: ${flag}`);
  stmts.ensureConfig.run(guildId);
  db.prepare(`UPDATE modlog_config SET ${flag} = ? WHERE guild_id = ?`).run(value ? 1 : 0, guildId);
}

// ─── Re-export audit helper for handlers that need it ────────────────────────
export { fetchAuditExecutor, sanitizeForCodeBlock };

// ─── getCasesForUser ──────────────────────────────────────────────────────────
// Alias used by lookup.js, returns up to `limit` most recent cases for a user.
export function getCasesForUser(guildId, targetId, limit = 10) {
  return db.prepare(`
    SELECT * FROM modlog_cases WHERE guild_id = ? AND target_id = ?
    ORDER BY case_number DESC LIMIT ?
  `).all(guildId, targetId, limit);
}

// ─── getCasesByExecutor ───────────────────────────────────────────────────────
export function getCasesByExecutor(guildId, executorId, limit = 10) {
  return db.prepare(`
    SELECT * FROM modlog_cases WHERE guild_id = ? AND executor_id = ?
    ORDER BY case_number DESC LIMIT ?
  `).all(guildId, executorId, limit);
}

// ─── getCaseCount ─────────────────────────────────────────────────────────────
export function getCaseCount(guildId) {
  return db.prepare(`SELECT COUNT(*) AS n FROM modlog_cases WHERE guild_id = ?`).get(guildId)?.n ?? 0;
}

// Color names this shim's callers pass (rolepersist.js, stripranks.js),
// mapped onto the real hex palette. logAction's own ACTION_COLORS is keyed
// on lowercase-hyphenated action strings like 'ban'/'role-add', which
// never matches these callers' free-text titles ('Role Rule Added' etc.),
// so their color was always silently discarded in favor of generic blue.
const COLOR_NAME_MAP = { orange: COLORS.WARNING, green: COLORS.SUCCESS, red: COLORS.DANGER, blue: COLORS.INFO };

// target/executor here are pre-formatted display strings that already
// include the ID, e.g. `<@&123> (\`123\`)`, this strips that suffix back
// off so logAction's own `${tag} (\`${id}\`)` formatting doesn't double it.
function stripIdSuffix(tag, id) {
  if (!tag || !id) return tag;
  const suffix = ` (\`${id}\`)`;
  return tag.endsWith(suffix) ? tag.slice(0, -suffix.length) : tag;
}

// ─── sendModLog ───────────────────────────────────────────────────────────────
// Compatibility shim used by stripranks.js and similar commands that call
// sendModLog(client, guildId, { action, color, target, targetId, executorId,
//            executor, reason, fields[] }).
// Maps to the canonical logAction() call. Previously dropped `target`
// entirely and never destructured `executor` at all, so every case logged
// through this shim rendered "undefined" for both the Target and Executor
// fields; `fields` was routed to `extra` (a DB-only JSON column nothing
// displays) instead of `extraFields` (what actually renders in the
// embed); and `color` was accepted but never forwarded, always rendering
// generic blue regardless of what the caller asked for.
export async function sendModLog(client, guildId, {
  action, target, targetId, executor, executorId, reason = 'No reason provided', fields = [], color,
} = {}) {
  return logAction({
    client, guildId, action, targetId, executorId,
    targetTag: stripIdSuffix(target, targetId) ?? 'Unknown',
    executorTag: stripIdSuffix(executor, executorId) ?? 'Unknown',
    reason,
    extraFields: fields,
    color: COLOR_NAME_MAP[color] ?? color,
  });
}
