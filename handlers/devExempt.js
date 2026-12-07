// ─── Dev exemptions (testing only) ────────────────────────────────────────────
// b!exempt lets a bot owner give a tester access to a feature that's still
// held back for everyone else (ACCESS), or skip a wait while testing (WAITS).
// A single beta command can be opened on its own: it's stored as `cmd:<name>`.
//
// Everything lives in this file and commands/debug/exempt.js. Each place that
// honours an exemption is one line tagged `dev-exempt`. To remove the whole
// thing:
//   1. grep -rn "dev-exempt" handlers commands events
//      and undo each tagged line (each comment says what it was before).
//   2. Delete this file and commands/debug/exempt.js.
//   3. Optionally: DROP TABLE dev_exemptions;
//
// Exemptions are kept in a table so they survive restarts, mirrored in memory
// because the command handler asks on every command. An exemption can have
// an end time; once it passes, it stops applying and is cleared on next load.
import db from '../db.js';

// Held features a tester can be let into.
export const ACCESS_FEATURES = {
  economy:     'The economy while it is gated: commands, b!help listing and reminders',
  backgrounds: 'Custom rank card backgrounds while they are switched off (uploads still need approval)',
  beta:        'Every command marked beta (or name one beta command to open just that)',
};
// Waits a tester can skip.
export const WAIT_FEATURES = {
  timers:     'Economy timers: work, crime, bounties, heists, jail, hunting, mining, fishing, begging, robbing, NPC encounters, injuries',
  daily:      'Daily claim any time; the streak still counts up each claim',
  expedition: 'Expeditions are back as soon as they leave',
  commands:   'Per-command cooldowns (bot owners already skip these)',
};
export const EXEMPT_FEATURES = { ...ACCESS_FEATURES, ...WAIT_FEATURES };

// A beta command is open to this person through `beta` or its own name.
export const betaCommandOpen = (userId, commandName) => isExempt(userId, 'beta') || isExempt(userId, `cmd:${commandName}`);

db.exec(`
  CREATE TABLE IF NOT EXISTS dev_exemptions (
    user_id    TEXT NOT NULL,
    feature    TEXT NOT NULL,
    added_by   TEXT,
    added_at   INTEGER NOT NULL,
    expires_at INTEGER,
    PRIMARY KEY (user_id, feature)
  );
`);

const q = {
  all:    db.prepare(`SELECT * FROM dev_exemptions ORDER BY user_id, feature`),
  put:    db.prepare(`INSERT INTO dev_exemptions (user_id, feature, added_by, added_at, expires_at) VALUES (?, ?, ?, ?, ?)
                      ON CONFLICT (user_id, feature) DO UPDATE SET added_by = excluded.added_by, added_at = excluded.added_at, expires_at = excluded.expires_at`),
  del:    db.prepare(`DELETE FROM dev_exemptions WHERE user_id = ? AND feature = ?`),
  delAll: db.prepare(`DELETE FROM dev_exemptions WHERE user_id = ?`),
  purge:  db.prepare(`DELETE FROM dev_exemptions WHERE expires_at IS NOT NULL AND expires_at <= ?`),
};

const nowS = () => Math.floor(Date.now() / 1000);
let cache = null; // userId -> Map(feature -> expires_at | null)

function load() {
  q.purge.run(nowS());
  cache = new Map();
  for (const r of q.all.all()) {
    if (!cache.has(r.user_id)) cache.set(r.user_id, new Map());
    cache.get(r.user_id).set(r.feature, r.expires_at);
  }
}

export function isExempt(userId, feature) {
  if (!cache) load();
  const m = cache.get(String(userId));
  if (!m || !m.has(feature)) return false;
  const until = m.get(feature);
  return until == null || until > nowS();
}

export function addExemptions(userId, features, addedBy, seconds = null) {
  const at = nowS(), until = seconds ? at + seconds : null;
  db.transaction(() => { for (const f of features) q.put.run(String(userId), f, addedBy ?? null, at, until); })();
  load();
  return until;
}

export function removeExemptions(userId, features) {
  let n = 0;
  db.transaction(() => {
    if (features.includes('all')) n = q.delAll.run(String(userId)).changes;
    else for (const f of features) n += q.del.run(String(userId), f).changes;
  })();
  load();
  return n;
}

export function listExemptions() {
  load();
  return q.all.all();
}
