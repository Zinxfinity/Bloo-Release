// ─── Resend requests from the dashboard ─────────────────────────────────────
// dashboard/routes/antiraid.js queues "send this member a new verification"
// here, since only the bot can DM. Checked every 5 seconds; the result goes
// back on the row for the dashboard page to show. Done rows go after a day.
import db from '../../db.js';
import logger from '../../utils/logger.js';
import * as resilience from '../resilience.js';
import { isGuildBlocked } from '../guildBlacklist.js';
import { getPrefix } from '../guildSettings.js';
import { resendVerification, describeResend } from './index.js';

db.exec(`CREATE TABLE IF NOT EXISTS verify_resend_queue (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id     TEXT    NOT NULL,
  user_id      TEXT    NOT NULL,
  requested_by TEXT    NOT NULL,
  queued_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  status       TEXT    NOT NULL DEFAULT 'queued',
  ok           INTEGER,
  result       TEXT,
  done_at      INTEGER
)`);

const q = {
  queued: db.prepare(`SELECT * FROM verify_resend_queue WHERE status = 'queued' ORDER BY id LIMIT 5`),
  done:   db.prepare(`UPDATE verify_resend_queue SET status = 'done', ok = ?, result = ?, done_at = unixepoch() WHERE id = ?`),
  prune:  db.prepare(`DELETE FROM verify_resend_queue WHERE queued_at < unixepoch() - 86400`),
};

// Mentions mean nothing on a web page, so name the member and channel plainly.
const plain = (text, username) => text
  .replace(/<@!?\d+>/g, username ? `@${username}` : 'that member')
  .replace(/<#\d+>/g, 'your verify channel');

export async function processResendQueue(client) {
  for (const row of q.queued.all()) {
    let ok = false, text;
    try {
      if (isGuildBlocked(row.guild_id)) {
        text = 'Bloo is turned off in this server.';
      } else {
        const r = await resendVerification(client, row.guild_id, row.user_id);
        ({ ok, text } = describeResend(r, row.user_id, getPrefix(row.guild_id) ?? 'b!'));
        text = plain(text, r.username);
      }
    } catch (err) {
      logger.warn(`[ANTIRAID] Resend for ${row.user_id} in ${row.guild_id} failed:`, err.message);
      text = 'That didn\'t work. Please try again.';
    }
    q.done.run(ok ? 1 : 0, text, row.id);
  }
}

let _timer = null;
export function startVerifyResendPoller(client) {
  if (_timer) return;
  const tick = () => resilience.runLight('antiraid.resendQueue', () => processResendQueue(client));
  _timer = setInterval(tick, 5_000);
  _timer.unref?.();
  setInterval(() => { try { q.prune.run(); } catch { /* next time */ } }, 3_600_000).unref?.();
  tick();
  logger.info('[ANTIRAID] Verification resend queue started (5s).');
}
