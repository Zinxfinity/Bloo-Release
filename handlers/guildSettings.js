import db from '../db.js';

// ─── In-memory cache ──────────────────────────────────────────────────────────
// Map<guildId, { prefix, modlogChannelId, updatedAt }>
const cache = new Map();

// ─── Prepared statements ──────────────────────────────────────────────────────
const stmts = {
  get: db.prepare(`
    SELECT prefix, modlog_channel_id, updated_at
    FROM guild_settings WHERE guild_id = ?
  `),
  setPrefix: db.prepare(`
    UPDATE guild_settings
    SET prefix = ?, updated_at = unixepoch()
    WHERE guild_id = ?
  `),
  setModlog: db.prepare(`
    UPDATE guild_settings
    SET modlog_channel_id = ?, updated_at = unixepoch()
    WHERE guild_id = ?
  `),
  // prefix supplied explicitly rather than relying on guild_settings'
  // SQL-level DEFAULT 'b!' (db.js), that default is static and can never
  // reflect a changed PREFIX env var. Without this, getPrefix() below
  // would return the correct env-derived prefix on a brand new guild's
  // very first call (before this row existed) and then silently revert
  // to the SQL default on every call after, once the row it just
  // created is actually read back.
  ensure: db.prepare(`
    INSERT OR IGNORE INTO guild_settings (guild_id, prefix, updated_at)
    VALUES (?, ?, unixepoch())
  `),
};

// ─── Prefix rules ─────────────────────────────────────────────────────────────
// Shared by b!prefix and the dashboard.
export function prefixProblem(p) {
  const s = String(p ?? '');
  if (!s) return 'The prefix can\'t be empty.';
  if (s.length > 10) return 'The prefix must be 10 characters or fewer.';
  if (/\s/.test(s)) return 'The prefix can\'t contain spaces.';
  if (/^[<@#:]/.test(s)) return 'The prefix can\'t start with <, @, # or :, since those start mentions and emoji.';
  return null;
}

// ─── ensure ───────────────────────────────────────────────────────────────────
export function ensureGuild(guildId) {
  stmts.ensure.run(guildId, process.env.PREFIX ?? 'b!');
}

// ─── getPrefix ────────────────────────────────────────────────────────────────
export function getPrefix(guildId) {
  const cached = cache.get(guildId);
  const row    = stmts.get.get(guildId);

  if (!row) {
    ensureGuild(guildId);
    return process.env.PREFIX ?? 'b!';
  }

  // If DB is newer than cache, re-read (dashboard writes directly to DB)
  if (!cached || row.updated_at > cached.updatedAt) {
    cache.set(guildId, {
      prefix:           row.prefix          ?? process.env.PREFIX ?? 'b!',
      modlogChannelId:  row.modlog_channel_id ?? null,
      updatedAt:        row.updated_at,
    });
  }

  return cache.get(guildId).prefix;
}

// ─── getModlogChannel ─────────────────────────────────────────────────────────
export function getModlogChannel(guildId) {
  const cached = cache.get(guildId);
  const row    = stmts.get.get(guildId);
  if (!row) return null;

  if (!cached || row.updated_at > cached.updatedAt) {
    cache.set(guildId, {
      prefix:          row.prefix          ?? process.env.PREFIX ?? 'b!',
      modlogChannelId: row.modlog_channel_id ?? null,
      updatedAt:       row.updated_at,
    });
  }

  return cache.get(guildId).modlogChannelId;
}

// ─── setPrefix ────────────────────────────────────────────────────────────────
export function setPrefix(guildId, prefix) {
  ensureGuild(guildId);
  stmts.setPrefix.run(prefix, guildId);
  cache.delete(guildId); // invalidate immediately
}

// ─── setModlogChannel ─────────────────────────────────────────────────────────
export function setModlogChannel(guildId, channelId) {
  ensureGuild(guildId);
  stmts.setModlog.run(channelId, guildId);
  cache.delete(guildId);
}

// ─── invalidate ───────────────────────────────────────────────────────────────
export function invalidateGuild(guildId) {
  cache.delete(guildId);
}

// ─── Command cooldown ─────────────────────────────────────────────────────────
// How long members wait between uses of the same command, chosen per server
// between COOLDOWN_MIN_S and COOLDOWN_MAX_S (NULL = the minimum). The
// minimum is also the hard limit for everyone but bot owners; members with
// Administrator or Manage Messages skip any extra wait a server adds. The
// rules themselves live in handlers/commandHandler.js (Gate 3).
export const COOLDOWN_MIN_S = 3;
export const COOLDOWN_MAX_S = 10;
try { db.exec('ALTER TABLE guild_settings ADD COLUMN command_cooldown_s INTEGER'); } catch { /* already there */ }
const cooldownStmts = {
  get: db.prepare('SELECT command_cooldown_s AS s FROM guild_settings WHERE guild_id = ?'),
  set: db.prepare('UPDATE guild_settings SET command_cooldown_s = ?, updated_at = unixepoch() WHERE guild_id = ?'),
};

export function getCommandCooldown(guildId) {
  const s = Number(cooldownStmts.get.get(guildId)?.s);
  return Number.isFinite(s) && s > 0 ? Math.min(Math.max(Math.round(s), COOLDOWN_MIN_S), COOLDOWN_MAX_S) : COOLDOWN_MIN_S;
}

// seconds = null resets to the minimum. Throws on anything outside the range.
export function setCommandCooldown(guildId, seconds) {
  let value = null;
  if (seconds != null) {
    value = Number(seconds);
    if (!Number.isInteger(value) || value < COOLDOWN_MIN_S || value > COOLDOWN_MAX_S) {
      throw new RangeError(`The cooldown must be a whole number of seconds from ${COOLDOWN_MIN_S} to ${COOLDOWN_MAX_S}.`);
    }
    if (value === COOLDOWN_MIN_S) value = null;
  }
  ensureGuild(guildId);
  cooldownStmts.set.run(value, guildId);
  return value ?? COOLDOWN_MIN_S;
}

// ─── Command messages ─────────────────────────────────────────────────────────
// Whether Bloo deletes the message a command was typed in once it has run,
// per group (b!cmdsettings, or Bloo Core on the dashboard), and whether its
// replies ping the person. Deleting is the default for every group;
// developer commands are always deleted. Moderation deletes (blocked
// channels, shadowbans) happen whatever this says.
export const CMD_MESSAGE_GROUPS = ['general', 'staff', 'economy'];
const KEEP_COLS = { general: 'keep_cmd_general', staff: 'keep_cmd_staff', economy: 'keep_cmd_economy' };
for (const col of [...Object.values(KEEP_COLS).map(c => `${c} INTEGER NOT NULL DEFAULT 0`), 'reply_ping INTEGER NOT NULL DEFAULT 1']) {
  try { db.exec(`ALTER TABLE guild_settings ADD COLUMN ${col}`); } catch { /* already there */ }
}
const cmdMsgGet = db.prepare(`SELECT ${Object.values(KEEP_COLS).join(', ')}, reply_ping FROM guild_settings WHERE guild_id = ?`);

export function getCommandMessageSettings(guildId) {
  const r = cmdMsgGet.get(guildId);
  return {
    keep: Object.fromEntries(CMD_MESSAGE_GROUPS.map(g => [g, !!r?.[KEEP_COLS[g]]])),
    replyPing: r ? !!r.reply_ping : true,
  };
}

// key: 'general' | 'staff' | 'economy' (keep the command message) or 'ping'.
export function setCommandMessageSetting(guildId, key, on) {
  const col = key === 'ping' ? 'reply_ping' : KEEP_COLS[key];
  if (!col) throw new RangeError(`Unknown command message setting: ${key}`);
  ensureGuild(guildId);
  db.prepare(`UPDATE guild_settings SET ${col} = ?, updated_at = unixepoch() WHERE guild_id = ?`).run(on ? 1 : 0, guildId);
  return getCommandMessageSettings(guildId);
}

// Which group a command's message falls under, or 'developer' (always deleted).
export function commandMessageGroup(command) {
  if (!command) return 'general';
  if (command.category === 'debug' || command.requiredPermission === 'BOT_OWNER') return 'developer';
  if (command.category === 'economy') return 'economy';
  return command.requiredPermission != null ? 'staff' : 'general';
}

// Delete the command message after it ran? tag = a b!tag response (general).
export function shouldDeleteCommandMessage(guildId, command) {
  const group = commandMessageGroup(command);
  if (group === 'developer') return true;
  return !getCommandMessageSettings(guildId).keep[group];
}
