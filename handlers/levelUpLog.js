// ============================================================
//  handlers/levelUpLog.js
//
//  A short record of who reached which level, and when, so the weekly recap
//  (handlers/recapSystem.js) can say "Sam reached level 12 this week".
//  Only level-ups from chatting are recorded (the ones members see
//  announced), not staff adjusting XP. Kept 30 days, then deleted; the
//  privacy page says so.
// ============================================================

import db from '../db.js';

export const LEVELUP_KEEP_DAYS = 30;

db.exec(`
  CREATE TABLE IF NOT EXISTS xp_levelups (
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    level     INTEGER NOT NULL,
    at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_xp_levelups_guild ON xp_levelups (guild_id, at);
`);

const q = {
  add:   db.prepare('INSERT INTO xp_levelups (guild_id, user_id, level, at) VALUES (?, ?, ?, ?)'),
  prune: db.prepare('DELETE FROM xp_levelups WHERE at < ?'),
};

let lastPrune = 0;

export function recordLevelUp(guildId, userId, level) {
  try {
    const now = Math.floor(Date.now() / 1000);
    q.add.run(String(guildId), String(userId), Number(level), now);
    if (Date.now() - lastPrune > 6 * 60 * 60_000) {
      lastPrune = Date.now();
      q.prune.run(now - LEVELUP_KEEP_DAYS * 86400);
    }
  } catch { /* a missed record only shortens one recap */ }
}

// The highest level each member reached between two times (seconds).
export function levelUpsBetween(guildId, fromS, toS) {
  try {
    return db.prepare(`
      SELECT user_id, MAX(level) AS level FROM xp_levelups
      WHERE guild_id = ? AND at >= ? AND at < ?
      GROUP BY user_id ORDER BY level DESC
    `).all(guildId, fromS, toS);
  } catch { return []; }
}
