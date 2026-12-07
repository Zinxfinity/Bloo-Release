// ─── Logging settings ─────────────────────────────────────────────────────────
// Kinds that existed before keep their old switches (message_log_config and
// modlog_config), so every server's settings carry over untouched. New kinds
// are switched in log_kind_settings, off until a server turns them on.
//
// Where logs go:
//   - the log channel (message_log_config.channel_id), as before,
//   - or a group's own channel (log_group_channels), which wins for that group,
//   - and if that channel is a forum, Bloo keeps one post per group in it
//     (log_forum_posts) and logs inside the post. Requested by gatomutualista.
import db from '../../db.js';
import { KIND, LOG_GROUPS } from './kinds.js';
import '../messageLogger.js'; // message_log_config, message_log_ignored
import '../modLog.js';        // modlog_config

db.exec(`
  CREATE TABLE IF NOT EXISTS log_kind_settings (
    guild_id TEXT NOT NULL,
    kind     TEXT NOT NULL,
    enabled  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, kind)
  );
  CREATE TABLE IF NOT EXISTS log_group_channels (
    guild_id   TEXT NOT NULL,
    grp        TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, grp)
  );
  CREATE TABLE IF NOT EXISTS log_forum_posts (
    guild_id  TEXT NOT NULL,
    forum_id  TEXT NOT NULL,
    grp       TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, forum_id, grp)
  );
`);

// Prepared on first use: this file and the old log modules import each other,
// so on a fresh database their tables may not exist yet when this loads.
const SQL = {
  msg: `SELECT * FROM message_log_config WHERE guild_id = ?`,
  mod: `SELECT * FROM modlog_config WHERE guild_id = ?`,
  ensureMsg: `INSERT OR IGNORE INTO message_log_config (guild_id) VALUES (?)`,
  ensureMod: `INSERT OR IGNORE INTO modlog_config (guild_id) VALUES (?)`,
  kind: `SELECT enabled FROM log_kind_settings WHERE guild_id = ? AND kind = ?`,
  kinds: `SELECT kind, enabled FROM log_kind_settings WHERE guild_id = ?`,
  setKind: `INSERT INTO log_kind_settings (guild_id, kind, enabled) VALUES (?, ?, ?) ON CONFLICT(guild_id, kind) DO UPDATE SET enabled = excluded.enabled`,
  groupCh: `SELECT channel_id FROM log_group_channels WHERE guild_id = ? AND grp = ?`,
  groupChs: `SELECT grp, channel_id FROM log_group_channels WHERE guild_id = ?`,
  setGroupCh: `INSERT INTO log_group_channels (guild_id, grp, channel_id) VALUES (?, ?, ?) ON CONFLICT(guild_id, grp) DO UPDATE SET channel_id = excluded.channel_id`,
  clearGroupCh: `DELETE FROM log_group_channels WHERE guild_id = ? AND grp = ?`,
  post: `SELECT thread_id FROM log_forum_posts WHERE guild_id = ? AND forum_id = ? AND grp = ?`,
  setPost: `INSERT INTO log_forum_posts (guild_id, forum_id, grp, thread_id) VALUES (?, ?, ?, ?) ON CONFLICT(guild_id, forum_id, grp) DO UPDATE SET thread_id = excluded.thread_id`,
  clearPost: `DELETE FROM log_forum_posts WHERE guild_id = ? AND forum_id = ? AND grp = ?`,
  ignored: `SELECT 1 FROM message_log_ignored WHERE guild_id = ? AND channel_id = ?`,
};
const prepared = new Map();
const q = new Proxy({}, { get: (_, name) => { if (!prepared.has(name)) prepared.set(name, db.prepare(SQL[name])); return prepared.get(name); } });

const splitColumn = c => { const [table, column] = c.split('.'); return { table, column }; };
const COLUMN_RE = /^[a-z_]+$/;

export function kindOn(guildId, key) {
  const k = KIND[key];
  if (!k) return false;
  if (k.column) {
    const { table, column } = splitColumn(k.column);
    const row = table === 'message_log_config' ? q.msg.get(guildId) : q.mod.get(guildId);
    return !!row?.[column];
  }
  return !!q.kind.get(guildId, key)?.enabled;
}

export function setKind(guildId, key, on) {
  const k = KIND[key];
  if (!k) throw new Error(`Unknown log kind: ${key}`);
  if (k.column) {
    const { table, column } = splitColumn(k.column);
    if (!COLUMN_RE.test(column)) throw new Error('bad column');
    if (table === 'message_log_config') { q.ensureMsg.run(guildId); db.prepare(`UPDATE message_log_config SET ${column} = ?, updated_at = unixepoch() WHERE guild_id = ?`).run(on ? 1 : 0, guildId); }
    else { q.ensureMod.run(guildId); db.prepare(`UPDATE modlog_config SET ${column} = ? WHERE guild_id = ?`).run(on ? 1 : 0, guildId); }
    return;
  }
  q.setKind.run(guildId, key, on ? 1 : 0);
}

// Every kind's switch, for the dashboard and b!modlog status.
export function allKinds(guildId) {
  return Object.fromEntries(Object.keys(KIND).map(key => [key, kindOn(guildId, key)]));
}

export function logStyle(guildId) {
  return q.msg.get(guildId)?.log_style ?? 'detailed';
}
export const includeBots = guildId => !!q.msg.get(guildId)?.log_bot;
export const isIgnoredChannel = (guildId, channelId) => !!(channelId && q.ignored.get(guildId, channelId));

// Switches logging off after the log channel turned out to be gone or
// closed to Bloo (the permission guard calls this). The switches stay.
export function clearMainChannel(guildId) {
  db.prepare(`UPDATE message_log_config SET channel_id = NULL, enabled = 0, updated_at = unixepoch() WHERE guild_id = ?`).run(guildId);
}
// The main log channel, when logging is on.
export function mainChannel(guildId) {
  const row = q.msg.get(guildId);
  return row?.enabled && row.channel_id ? row.channel_id : null;
}
export const groupChannel = (guildId, group) => q.groupCh.get(guildId, group)?.channel_id ?? null;
export const groupChannels = guildId => Object.fromEntries(q.groupChs.all(guildId).map(r => [r.grp, r.channel_id]));
export function setGroupChannel(guildId, group, channelId) {
  if (!LOG_GROUPS[group]) throw new Error(`Unknown log group: ${group}`);
  if (channelId) q.setGroupCh.run(guildId, group, channelId); else q.clearGroupCh.run(guildId, group);
}
// Where a group's logs go: its own channel, else the main log channel.
export const destinationFor = (guildId, group) => groupChannel(guildId, group) ?? mainChannel(guildId);

export const forumPost = (guildId, forumId, group) => q.post.get(guildId, forumId, group)?.thread_id ?? null;
export const setForumPost = (guildId, forumId, group, threadId) => q.setPost.run(guildId, forumId, group, threadId);
export const clearForumPost = (guildId, forumId, group) => q.clearPost.run(guildId, forumId, group);
