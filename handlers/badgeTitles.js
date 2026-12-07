// ─── Badge titles ─────────────────────────────────────────────────────────────
// Every economy badge grants a title ("the Diligent"). A player picks one of
// theirs to show, and it appears in economy commands, on the economy
// leaderboards, on their rank card and on the dashboard.
//
// Plain SQL on purpose: rank cards and the dashboard read titles without
// loading the economy. Earning badges happens in
// handlers/economy/progress/badges.js. A title only shows while its badge is
// still earned and still published in Content Studio.
import db from '../db.js';
import { teamRoles } from './teamRoles.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS eco_badges_earned (
    user_id    TEXT    NOT NULL,
    badge_key  TEXT    NOT NULL,
    tier       INTEGER NOT NULL DEFAULT 1,
    earned_at  INTEGER NOT NULL DEFAULT (unixepoch()),
    granted_by TEXT,
    PRIMARY KEY (user_id, badge_key)
  );
  CREATE TABLE IF NOT EXISTS eco_badge_titles (
    user_id   TEXT PRIMARY KEY,
    badge_key TEXT NOT NULL
  );
`);

// eco_content belongs to Content Studio and may not exist on a copy that has
// never run the economy, so these are prepared on first use.
// The badge query is prepared on its own, so team titles still work there.
let q = null;
function stmts() {
  if (q) return q;
  q = {
    chosen: db.prepare(`SELECT badge_key FROM eco_badge_titles WHERE user_id = ?`),
    set: db.prepare(`INSERT INTO eco_badge_titles (user_id, badge_key) VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET badge_key = excluded.badge_key`),
    clear: db.prepare(`DELETE FROM eco_badge_titles WHERE user_id = ?`),
  };
  try {
    q.earned = db.prepare(`
      SELECT e.badge_key, c.published FROM eco_badges_earned e
      JOIN eco_content c ON c.kind = 'badge' AND c.key = e.badge_key AND c.published IS NOT NULL AND c.archived = 0
      WHERE e.user_id = ? ORDER BY e.earned_at`);
  } catch { q.earned = null; } // no Content Studio here; retried on the next restart
  return q;
}

// Titles a player has earned: [{ key, name, emoji, title }].
// Team roles (handlers/teamRoles.js) give titles too, keyed "team:<role>":
// "Bloo Developer", or "Former Bloo Developer" after leaving. They work even
// on a copy without the economy.
export function earnedTitles(userId) {
  let badges = [];
  try {
    badges = (stmts().earned?.all(String(userId)) ?? []).map(r => {
      const b = JSON.parse(r.published);
      return { key: r.badge_key, name: b.name, emoji: b.emoji ?? '', title: String(b.title ?? '').trim() };
    }).filter(t => t.title);
  } catch { badges = []; }
  const team = teamRoles(userId).map(r => ({ key: `team:${r.role}`, name: r.label, emoji: r.emoji, title: r.title, team: true }));
  return [...team, ...badges];
}

export function chosenTitleKey(userId) {
  try { return stmts().chosen.get(String(userId))?.badge_key ?? null; } catch { return null; }
}

// The title to show next to a player's name, or null.
export function shownTitle(userId) {
  const key = chosenTitleKey(userId);
  if (!key) return null;
  return earnedTitles(userId).find(t => t.key === key)?.title ?? null;
}

// Pick a title by badge key, or null to hide it. Only earned badges.
export function chooseTitle(userId, badgeKey) {
  try {
    if (!badgeKey) { stmts().clear.run(String(userId)); return { ok: true, title: null }; }
    const t = earnedTitles(userId).find(x => x.key === badgeKey);
    if (!t) return { ok: false, reason: 'not-earned' };
    stmts().set.run(String(userId), badgeKey);
    return { ok: true, title: t.title };
  } catch { return { ok: false, reason: 'unavailable' }; }
}

export function clearTitleIf(userId, badgeKey) {
  try { if (chosenTitleKey(userId) === badgeKey) stmts().clear.run(String(userId)); } catch { /* not set up */ }
}
