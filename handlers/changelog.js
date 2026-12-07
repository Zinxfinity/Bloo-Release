// ─── Changelog ────────────────────────────────────────────────────────────────
// Single owner of the changelog tables. Used by the bot-owner dashboard page
// (Developer → Changelog), the bot-owner `b!changelog` command, the public
// API behind bloo-bot.xyz/docs/changelog (dashboard/routes/changelog.js) and
// scripts/changelog-drafts.mjs, which pull.sh runs after every deploy.
//
// An entry is one titled change with a short Markdown body and topic tags.
// Entries without a release are drafts. Publishing gathers every draft into
// a release with a version and build number, and posts it to Fluxer through
// the changelog webhook. Commit messages from each deploy arrive as a draft
// entry so nothing slips through, to be edited or deleted before publishing.
import db from '../db.js';
import { webhookHosts } from '../config/instance.js';

export const TAGS = ['moderation', 'verification', 'tickets', 'xp', 'economy', 'community', 'feeds', 'dashboard', 'docs', 'commands', 'fixes', 'performance', 'security'];
const MAX_TITLE = 120;
const MAX_BODY = 3000;
const SITE = () => (process.env.SITE_URL || 'https://bloo-bot.xyz').replace(/\/+$/, '');

db.exec(`
  CREATE TABLE IF NOT EXISTS changelog_releases (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    version            TEXT    NOT NULL UNIQUE,
    build              INTEGER NOT NULL,
    published_at       INTEGER NOT NULL,
    published_by       TEXT,
    webhook_status     TEXT,
    webhook_error      TEXT,
    webhook_posted_at  INTEGER
  );
  CREATE TABLE IF NOT EXISTS changelog_entries (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    release_id  INTEGER,
    title       TEXT    NOT NULL,
    body        TEXT    NOT NULL DEFAULT '',
    tags        TEXT    NOT NULL DEFAULT '[]',
    source      TEXT    NOT NULL DEFAULT 'manual',
    position    INTEGER NOT NULL DEFAULT 0,
    created_by  TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_changelog_entries_release ON changelog_entries (release_id, position);
  CREATE TABLE IF NOT EXISTS changelog_commits (
    sha        TEXT PRIMARY KEY,
    entry_id   INTEGER,
    seen_at    INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS changelog_config (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);
// Who an entry credits (2026-11-25): [{ name, user, kind, for }]. The 🏅 line
// is written into the body when the draft is made; people with a user ID are
// credited as Contributors when the release is published (creditRelease).
try { db.exec(`ALTER TABLE changelog_entries ADD COLUMN credits TEXT NOT NULL DEFAULT '[]'`); } catch { /* already there */ }

export class ChangelogError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// ── Validation ──────────────────────────────────────────────────────────────
function cleanText(s, max, field, required = true) {
  const v = String(s ?? '').replace(/\r\n/g, '\n').trim();
  if (required && !v) throw new ChangelogError(`${field} is required.`);
  if (v.length > max) throw new ChangelogError(`${field} can be at most ${max} characters.`);
  return v;
}
function cleanTags(tags) {
  const list = (Array.isArray(tags) ? tags : String(tags ?? '').split(','))
    .map(t => String(t).trim().toLowerCase()).filter(Boolean);
  const bad = list.filter(t => !TAGS.includes(t));
  if (bad.length) throw new ChangelogError(`Unknown tag${bad.length > 1 ? 's' : ''}: ${bad.join(', ')}. Use: ${TAGS.join(', ')}.`);
  return [...new Set(list)];
}
const parseVersion = v => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? '').trim());
  return m ? m.slice(1, 4).map(Number) : null;
};
const cmpVersion = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
export const releaseTag = version => `release-${version.replace(/\./g, '-')}`;
export const releaseAnchor = version => `v${version.replace(/\./g, '-')}`;

// ── Rows ────────────────────────────────────────────────────────────────────
const q = {
  drafts:       db.prepare(`SELECT * FROM changelog_entries WHERE release_id IS NULL ORDER BY position, id`),
  entry:        db.prepare(`SELECT * FROM changelog_entries WHERE id = ?`),
  maxPos:       db.prepare(`SELECT COALESCE(MAX(position), 0) AS p FROM changelog_entries WHERE release_id IS NULL`),
  insert:       db.prepare(`INSERT INTO changelog_entries (title, body, tags, source, position, created_by, created_at, updated_at, credits) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  update:       db.prepare(`UPDATE changelog_entries SET title = ?, body = ?, tags = ?, updated_at = ? WHERE id = ?`),
  del:          db.prepare(`DELETE FROM changelog_entries WHERE id = ?`),
  lastRelease:  db.prepare(`SELECT * FROM changelog_releases ORDER BY build DESC LIMIT 1`),
  release:      db.prepare(`SELECT * FROM changelog_releases WHERE id = ?`),
  releases:     db.prepare(`SELECT * FROM changelog_releases ORDER BY build DESC LIMIT ?`),
  releasesOld:  db.prepare(`SELECT * FROM changelog_releases WHERE build < ? ORDER BY build DESC LIMIT ?`),
  entriesOf:    db.prepare(`SELECT * FROM changelog_entries WHERE release_id = ? ORDER BY position, id`),
  insertRel:    db.prepare(`INSERT INTO changelog_releases (version, build, published_at, published_by) VALUES (?, ?, ?, ?)`),
  assign:       db.prepare(`UPDATE changelog_entries SET release_id = ? WHERE release_id IS NULL`),
  hook:         db.prepare(`UPDATE changelog_releases SET webhook_status = ?, webhook_error = ?, webhook_posted_at = ? WHERE id = ?`),
  commitSeen:   db.prepare(`SELECT 1 FROM changelog_commits WHERE sha = ?`),
  commitAdd:    db.prepare(`INSERT OR IGNORE INTO changelog_commits (sha, entry_id, seen_at) VALUES (?, ?, ?)`),
  cfgGet:       db.prepare(`SELECT value FROM changelog_config WHERE key = ?`),
  cfgSet:       db.prepare(`INSERT INTO changelog_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  cfgDel:       db.prepare(`DELETE FROM changelog_config WHERE key = ?`),
};

const parseCredits = s => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
const view = e => ({ id: e.id, title: e.title, body: e.body, tags: JSON.parse(e.tags || '[]'), credits: parseCredits(e.credits), source: e.source, createdAt: e.created_at, updatedAt: e.updated_at });

// Credits from a day file or the dashboard: up to 10 of { name, user, kind, for }.
// name is how they're shown (Aplyet#5424); user is their Fluxer ID, needed for
// the Contributor badge; kind is idea (default), bug or other; for overrides
// the "for suggesting this one" wording.
export function cleanCredits(list) {
  if (list == null) return [];
  if (!Array.isArray(list)) throw new ChangelogError('credits must be a list.');
  return list.slice(0, 10).map(c => {
    const name = String(c?.name ?? '').trim().slice(0, 64);
    if (!name) throw new ChangelogError('Each credit needs a name.');
    const user = c?.user ? String(c.user).trim() : null;
    if (user && !/^\d{15,22}$/.test(user)) throw new ChangelogError(`"${name}" has a user that isn't a Fluxer ID.`);
    const kind = ['idea', 'bug', 'other'].includes(c?.kind) ? c.kind : 'idea';
    const why = c?.for ? String(c.for).trim().slice(0, 120) : null;
    return { name, user, kind, ...(why ? { for: why } : {}) };
  });
}

// ── Drafts ──────────────────────────────────────────────────────────────────
export function listDrafts() { return q.drafts.all().map(view); }

export function addDraft({ title, body, tags, credits }, by, source = 'manual') {
  const now = Date.now();
  const people = cleanCredits(credits);
  let text = cleanText(body, MAX_BODY, 'Body', false);
  for (const c of people) text = withMention(text, c.name, c.for ?? MENTION_REASONS[c.kind]);
  const id = Number(q.insert.run(
    cleanText(title, MAX_TITLE, 'Title'), text,
    JSON.stringify(cleanTags(tags)), source, q.maxPos.get().p + 1, by ?? null, now, now, JSON.stringify(people),
  ).lastInsertRowid);
  return view(q.entry.get(id));
}

function draftOrThrow(id) {
  const e = q.entry.get(Number(id));
  if (!e) throw new ChangelogError('That entry does not exist.');
  if (e.release_id != null) throw new ChangelogError('That entry is already published and can no longer be changed.');
  return e;
}

export function editDraft(id, { title, body, tags }) {
  const e = draftOrThrow(id);
  q.update.run(
    title === undefined ? e.title : cleanText(title, MAX_TITLE, 'Title'),
    body === undefined ? e.body : cleanText(body, MAX_BODY, 'Body', false),
    tags === undefined ? e.tags : JSON.stringify(cleanTags(tags)),
    Date.now(), e.id,
  );
  return view(q.entry.get(e.id));
}

export function deleteDraft(id) { q.del.run(draftOrThrow(id).id); }

// ── Honourable mentions ─────────────────────────────────────────────────────
// One line at the end of a draft: "🏅 **Honourable mention:** Name#1234, for
// reporting this one." A second person joins the same line ("A, B, for ...").
const MENTION_RE = /\n*🏅 \*\*Honourable mention:\*\* ([^\n]*?), (for [^\n]*)$/;
export const MENTION_REASONS = { bug: 'for reporting this one.', idea: 'for suggesting this one.', other: 'for helping with this one.' };

// The body with `name` added to its 🏅 line (made if there isn't one).
function withMention(text, name, why) {
  const who = String(name ?? '').trim().slice(0, 64);
  if (!who) throw new ChangelogError('Who should be mentioned?');
  let reason = String(why ?? '').trim() || MENTION_REASONS.idea;
  if (!/^for\b/i.test(reason)) reason = `for ${reason}`;
  if (!/[.!?]$/.test(reason)) reason += '.';
  const body = String(text ?? '').replace(/\s+$/, '');
  const had = body.match(MENTION_RE);
  if (!had) return `${body}${body ? '\n\n' : ''}🏅 **Honourable mention:** ${who}, ${reason}`;
  const names = had[1].split(/,\s*/);
  if (names.some(n => n.toLowerCase() === who.toLowerCase())) return body; // already there
  return body.replace(MENTION_RE, `\n\n🏅 **Honourable mention:** ${[...names, who].join(', ')}, ${had[2]}`);
}

export function addMention(id, name, why) {
  const e = draftOrThrow(id);
  const next = withMention(e.body, name, why);
  return next === e.body.replace(/\s+$/, '') ? view(e) : editDraft(e.id, { body: next });
}

// A credit written as Name#1234 (how people are usually named in day files)
// turned into a Fluxer user ID (2026-12-06). Only an exact username and tag
// counts, never a display name or a partial match. Looked up in this order:
// another changelog credit that already ties that name to an ID, then the
// members of Bloo's support server, where reporters usually are. null when
// it can't be told for sure. `seen` caches lookups for one publish.
const TAGGED = /^(.+)#(\d{4})$/;
export async function resolveCreditName(name, seen = new Map()) {
  const m = String(name ?? '').trim().match(TAGGED);
  if (!m) return null;
  const key = `${m[1].toLowerCase()}#${m[2]}`;
  if (seen.has(key)) return seen.get(key);
  let found = null;

  const known = new Set();
  for (const row of db.prepare(`SELECT credits FROM changelog_entries WHERE credits LIKE ?`).all(`%${m[2]}%`)) {
    for (const c of parseCredits(row.credits)) if (c.user && nameKey(c.name) === key) known.add(String(c.user));
  }
  if (known.size === 1) found = [...known][0];

  if (!found && known.size === 0) {
    const { contributorRoleGuild } = await import('./contributors.js');
    const { restBase } = await import('../config/instance.js');
    const guild = contributorRoleGuild(), token = process.env.FLUXER_BOT_TOKEN;
    if (guild && token) {
      const match = list => (Array.isArray(list) ? list : [])
        .map(x => x.user ?? x)
        .filter(u => u?.id && String(u.username ?? '').toLowerCase() === m[1].toLowerCase() && String(u.discriminator ?? '') === m[2]);
      const get = async path => {
        const r = await fetch(`${restBase()}${path}`, { headers: { Authorization: `Bot ${token}` }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
        return r?.ok ? r.json().catch(() => null) : null;
      };
      let hits = match(await get(`/guilds/${guild}/members/search?query=${encodeURIComponent(m[1])}&limit=25`));
      // The search can miss; the support server is small enough to list.
      for (let after = '0', page = 0; !hits.length && page < 10; page++) {
        const batch = await get(`/guilds/${guild}/members?limit=1000&after=${after}`);
        if (!Array.isArray(batch) || !batch.length) break;
        hits = match(batch);
        after = String(batch[batch.length - 1]?.user?.id ?? '');
        if (batch.length < 1000 || !after) break;
      }
      const ids = new Set(hits.map(u => String(u.id)));
      if (ids.size === 1) found = [...ids][0];
    }
  }
  seen.set(key, found);
  return found;
}

// After publishing: credit everyone the release's entries name as a
// Contributor (badge, role, Contributors page), once per entry. A credit with
// only Name#1234 is looked up (resolveCreditName) and its ID saved on the
// entry. Returns who was credited and who couldn't be matched to a user.
export async function creditRelease(release, by = null) {
  const { creditContributor, hasChangelogCredit } = await import('./contributors.js');
  const credited = [], nameOnly = [];
  const seen = new Map();
  const save = db.prepare('UPDATE changelog_entries SET credits = ? WHERE id = ?');
  for (const e of release?.entries ?? []) {
    let changed = false;
    for (const c of e.credits ?? []) {
      if (!c.user) {
        const id = await resolveCreditName(c.name, seen).catch(() => null);
        if (id) { c.user = id; changed = true; }
      }
      if (changed && e.id) { save.run(JSON.stringify(e.credits), e.id); changed = false; }
      if (!c.user) { nameOnly.push(c.name); continue; }
      const note = String(e.title).slice(0, 200); // just what they helped with
      if (hasChangelogCredit(c.user, e.title)) continue;
      try {
        await creditContributor({ userId: c.user, name: c.name.replace(/#\d+$/, ''), kind: c.kind, note }, by);
        credited.push(c.name);
      } catch { nameOnly.push(c.name); }
    }
  }
  return { credited, nameOnly };
}

// Give a person their ID on every published entry that names them without
// one, and credit them as a Contributor once per entry (2026-12-05). Covers
// day-file credits written without `user` (publish could only list those as
// "named without an ID") and 🏅 lines typed straight into an entry's text,
// which had no credit at all. name is how they were written, like
// Aplyet#5424.
//
// A person is often credited by hand (b!contributor add) when their idea or
// report comes in, so the matching entry would be a second line for the same
// thing: that doubled eight credits on 2026-12-05. So nothing is credited
// unless picked: pick is null for a preview (nothing written), 'all', or a
// list of the 1-based numbers the preview showed. Picked entries get the ID
// written into their credits and a Contributor credit. Returns
// { entries: [{ n, title, version, credited }], existing: [notes] }.
const nameKey = n => String(n ?? '').trim().toLowerCase();
const KIND_FROM_TEXT = text => (/\breport/i.test(text) ? 'bug' : /\b(suggest|asking|asked|idea)/i.test(text) ? 'idea' : 'other');
export async function creditPastEntries(name, userId, by = null, pick = null) {
  const who = nameKey(name);
  if (!who) throw new ChangelogError('Whose name should be matched?');
  if (!/^\d{15,22}$/.test(String(userId ?? ''))) throw new ChangelogError('That isn\'t a Fluxer user.');
  const { creditContributor, listContributions, hasChangelogCredit } = await import('./contributors.js');
  const rows = db.prepare(`
    SELECT e.*, r.version FROM changelog_entries e JOIN changelog_releases r ON r.id = e.release_id
    ORDER BY r.build, e.position, e.id`).all();
  const save = db.prepare('UPDATE changelog_entries SET credits = ? WHERE id = ?');
  const theirs = () => listContributions().filter(r => r.user_id === String(userId));

  // Entries that name them and don't carry a credit for them yet.
  const found = [];
  for (const row of rows) {
    const credits = parseCredits(row.credits);
    let credit = credits.find(c => nameKey(c.name) === who);
    if (credit?.user && credit.user !== String(userId)) continue; // someone else with that name
    if (!credit) {
      const line = String(row.body ?? '').replace(/\s+$/, '').match(MENTION_RE);
      if (!line || !line[1].split(/,\s*/).some(n => nameKey(n) === who)) continue;
      credit = { name: String(name).trim().slice(0, 64), user: null, kind: KIND_FROM_TEXT(line[2]) };
      credits.push(credit);
    }
    const note = String(row.title).slice(0, 200);
    if (hasChangelogCredit(userId, row.title)) continue; // already credited for this entry
    found.push({ row, credits, credit, note, n: found.length + 1 });
  }

  const chosen = pick === 'all' ? new Set(found.map(f => f.n))
    : Array.isArray(pick) ? new Set(pick.map(Number)) : new Set();
  const bad = [...chosen].filter(n => !found.some(f => f.n === n));
  if (bad.length) throw new ChangelogError(`No entry ${bad.map(n => `#${n}`).join(', ')} in the list. Run it without numbers to see the list again.`);

  for (const f of found) {
    if (!chosen.has(f.n)) continue;
    f.credit.user = String(userId);
    save.run(JSON.stringify(f.credits), f.row.id);
    await creditContributor({ userId: String(userId), name: f.credit.name.replace(/#\d+$/, ''), kind: f.credit.kind ?? 'idea', note: f.note }, by);
  }
  return {
    entries: found.map(f => ({ n: f.n, title: f.row.title, version: f.row.version, credited: chosen.has(f.n) })),
    existing: theirs().filter(r => !chosen.size || !found.some(f => chosen.has(f.n) && f.note === r.note)).map(r => r.note || '(no note)'),
  };
}

export function removeMention(id) {
  const e = draftOrThrow(id);
  if (!MENTION_RE.test(e.body.replace(/\s+$/, ''))) return null;
  return editDraft(e.id, { body: e.body.replace(/\s+$/, '').replace(MENTION_RE, '') });
}

// Deploy commits become one draft per deploy, listing each new commit once.
// `commits` is [{ sha, subject }], oldest first. Returns the draft or null.
export function importCommits(commits, label) {
  const fresh = (commits ?? [])
    .map(c => ({ sha: String(c.sha ?? '').trim(), subject: String(c.subject ?? '').trim() }))
    .filter(c => c.sha && c.subject && !/^merge\b/i.test(c.subject) && !q.commitSeen.get(c.sha));
  if (!fresh.length) return null;
  return db.transaction(() => {
    const body = fresh.map(c => `- ${c.subject}`).join('\n').slice(0, MAX_BODY);
    const entry = addDraft({ title: `Deploy ${label || new Date().toISOString().slice(0, 10)} (review before publishing)`, body, tags: [] }, 'deploy', 'deploy');
    for (const c of fresh) q.commitAdd.run(c.sha, entry.id, Date.now());
    return entry;
  })();
}

// ── Releases ────────────────────────────────────────────────────────────────
export function latestRelease() {
  const r = q.lastRelease.get();
  return r ? releaseView(r) : null;
}

// The next version for patch/minor/major, counted from the last release (or
// from package.json's 2.0.0 before the first one).
export function suggestVersion(kind = 'minor', base = '2.0.0') {
  const [a, b, c] = parseVersion(q.lastRelease.get()?.version ?? base) ?? [2, 0, 0];
  return kind === 'major' ? `${a + 1}.0.0` : kind === 'patch' ? `${a}.${b}.${c + 1}` : `${a}.${b + 1}.0`;
}

export const publish = db.transaction(({ version }, by) => {
  const v = parseVersion(version);
  if (!v) throw new ChangelogError('Version must look like 2.1.0.');
  const clean = v.join('.');
  const last = q.lastRelease.get();
  if (last && cmpVersion(v, parseVersion(last.version)) <= 0) throw new ChangelogError(`Version must be higher than the last release, ${last.version}.`);
  const drafts = q.drafts.all();
  if (!drafts.length) throw new ChangelogError('There are no draft entries to publish.');
  const leftover = drafts.filter(d => d.source === 'deploy' && /review before publishing/i.test(d.title));
  if (leftover.length) throw new ChangelogError(`Review the deploy draft "${leftover[0].title}" first: rename it or delete it.`);
  const id = Number(q.insertRel.run(clean, (last?.build ?? 0) + 1, Date.now(), by ?? null).lastInsertRowid);
  q.assign.run(id);
  return releaseView(q.release.get(id));
});

function releaseView(r, { html = false } = {}) {
  const entries = q.entriesOf.all(r.id).map(view);
  const tag = releaseTag(r.version);
  return {
    id: r.id, version: r.version, build: r.build, publishedAt: r.published_at,
    anchor: releaseAnchor(r.version), url: `${SITE()}/docs/changelog/#${releaseAnchor(r.version)}`,
    webhook: { status: r.webhook_status, error: r.webhook_error, postedAt: r.webhook_posted_at },
    entries: entries.map(e => ({ ...e, tags: [...e.tags, tag], ...(html ? { html: renderMarkdown(e.body) } : {}) })),
  };
}

export function listReleases({ limit = 20 } = {}) { return q.releases.all(limit).map(r => releaseView(r)); }

// Public shape for the website: no user ids, no webhook details.
export function publicChangelog({ limit = 20, before } = {}) {
  const n = Math.min(50, Math.max(1, Number(limit) || 20));
  const rows = before ? q.releasesOld.all(Number(before), n) : q.releases.all(n);
  const releases = rows.map(r => {
    const { webhook, ...rest } = releaseView(r, { html: true });
    return { ...rest, entries: rest.entries.map(({ source, createdAt, updatedAt, ...e }) => e) };
  });
  return { releases, tags: TAGS, hasMore: rows.length === n && rows.at(-1).build > 1 };
}

// ── Markdown (the small subset entries use) ─────────────────────────────────
// Paragraphs, "- " bullets, **bold**, *italic*, `code` and [text](https://…).
// Everything is escaped first, so a body can never inject HTML.
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, text, url) => `<a href="${url}" rel="noopener">${text}</a>`)
    // A site path like /docs/api/ gets the site's address, so it works on the
    // changelog page, in the RSS feed and on a self-hosted copy alike.
    .replace(/\[([^\]]+)\]\((\/(?!\/)[^\s)]*)\)/g, (m, text, path) => `<a href="${SITE()}${path}">${text}</a>`);
}
export function renderMarkdown(md) {
  const out = [];
  let list = null, para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<ul>${list.map(li => `<li>${inline(li)}</li>`).join('')}</ul>`); list = null; } };
  for (const raw of String(md ?? '').split('\n')) {
    const line = raw.trim();
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (!line) { flushPara(); flushList(); }
    else if (bullet) { flushPara(); (list ??= []).push(bullet[1]); }
    else { flushList(); para.push(line); }
  }
  flushPara(); flushList();
  return out.join('');
}

// ── RSS ─────────────────────────────────────────────────────────────────────
export function rss() {
  const { releases } = publicChangelog({ limit: 30 });
  const items = releases.flatMap(r => r.entries.map(e => `
    <item>
      <title>${escapeHtml(`${e.title} (v${r.version})`)}</title>
      <link>${escapeHtml(r.url)}</link>
      <guid isPermaLink="false">bloo-changelog-${e.id}</guid>
      <pubDate>${new Date(r.publishedAt).toUTCString()}</pubDate>
      ${e.tags.map(t => `<category>${escapeHtml(t)}</category>`).join('')}
      <description>${escapeHtml(e.html)}</description>
    </item>`)).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Bloo changelog</title>
    <link>${SITE()}/docs/changelog/</link>
    <description>Every Bloo release, newest first.</description>
    <language>en</language>${items}
  </channel>
</rss>`;
}

// ── Webhook ─────────────────────────────────────────────────────────────────
// A webhook on Fluxer's servers or the self-hosted instance's (config/instance.js).
const WEBHOOK_PATH = /^\/(api\/)?(v\d+\/)?webhooks\/\d+\/[\w-]+$/;
const WEBHOOK_RE = { test: (v) => {
  try { const u = new URL(v); return u.protocol === 'https:' && webhookHosts().has(u.host.toLowerCase()) && WEBHOOK_PATH.test(u.pathname) && !u.search; }
  catch { return false; }
} };
export function getWebhookUrl() { return q.cfgGet.get('webhook_url')?.value || process.env.CHANGELOG_WEBHOOK_URL || ''; }
export function webhookSummary() {
  const url = getWebhookUrl();
  if (!url) return { configured: false };
  const id = /webhooks\/(\d+)\//.exec(url)?.[1];
  return { configured: true, fromEnv: !q.cfgGet.get('webhook_url')?.value, hint: id ? `webhook …${id.slice(-4)}` : 'set' };
}
export function setWebhookUrl(url) {
  const v = String(url ?? '').trim();
  if (!v) { q.cfgDel.run('webhook_url'); return webhookSummary(); }
  if (!WEBHOOK_RE.test(v)) throw new ChangelogError('That does not look like a Fluxer webhook URL (like https://api.fluxer.app/webhooks/<id>/<token>).');
  q.cfgSet.run('webhook_url', v);
  return webhookSummary();
}

const COLOR = 0x4ade80;
// One release as a single tidy embed: entry titles grouped by topic, with
// the full write-ups left on the docs changelog. Returned as a list of
// messages (always one) so postRelease stays the same shape.
const TOPIC_HEADINGS = {
  moderation: '🛡️ Moderation', verification: '🔐 Verification', tickets: '🎫 Tickets', xp: '⭐ XP and levels',
  economy: '💰 Economy', community: '💬 Community', feeds: '📰 Feeds', dashboard: '🖥️ Dashboard', docs: '📘 Docs',
  commands: '⌨️ Commands', performance: '⚡ Performance', security: '🔒 Security', fixes: '🔧 Fixes',
};
const TOPIC_ORDER = Object.keys(TOPIC_HEADINGS);
const DESC_LIMIT = 3900; // Fluxer's embed description limit is 4096; leave room for the "more" line

export function releaseMessages(release) {
  // Each entry goes under its first topic tag; untagged ones go under "Other".
  const groups = new Map();
  for (const e of release.entries) {
    const topic = e.tags.find(t => TOPIC_HEADINGS[t]) ?? 'other';
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic).push(e.title);
  }
  const order = [...groups.keys()].sort((a, b) => (TOPIC_ORDER.indexOf(a) + 1 || 99) - (TOPIC_ORDER.indexOf(b) + 1 || 99));

  const lines = [];
  let shown = 0;
  outer: for (const topic of order) {
    const block = [`**${TOPIC_HEADINGS[topic] ?? '✨ Other'}**`];
    for (const title of groups.get(topic)) {
      const next = [...lines, ...block, `• ${title}`].join('\n');
      if (next.length > DESC_LIMIT) { if (block.length > 1) lines.push(...block); break outer; }
      block.push(`• ${title}`);
      shown++;
    }
    lines.push(...block, '');
  }
  let desc = lines.join('\n').trim();
  const hidden = release.entries.length - shown;
  desc += `\n\n${hidden > 0 ? `…and ${hidden} more. ` : ''}[Read the full notes](${release.url})`;

  return [[{
    title: `Bloo v${release.version}`, url: release.url, color: COLOR,
    description: desc,
    footer: { text: `Build ${release.build} · ${release.entries.length} change${release.entries.length === 1 ? '' : 's'}` },
    timestamp: new Date(release.publishedAt).toISOString(),
  }]];
}

async function send(url, body) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(`${url}?wait=true`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    if (res.status === 429 && attempt === 0) {
      const data = await res.json().catch(() => ({}));
      const wait = Math.min(10, Number(data.retry_after ?? res.headers.get('retry-after') ?? 2));
      await new Promise(r => setTimeout(r, wait * 1000));
      continue;
    }
    if (!res.ok) throw new Error(`Fluxer answered ${res.status}`);
    return;
  }
  throw new Error('Fluxer is rate limiting the webhook; try again in a minute.');
}

// Posts a release to the changelog webhook and records how it went.
export async function postRelease(releaseId) {
  const row = q.release.get(Number(releaseId));
  if (!row) throw new ChangelogError('That release does not exist.');
  const url = getWebhookUrl();
  if (!url) { q.hook.run('skipped', 'No changelog webhook is set.', null, row.id); return { ok: false, status: 'skipped' }; }
  // Ping the updates role on a release's first successful post only, so a
  // repost after a failure or a deleted message doesn't ping everyone twice.
  const role = /^\d{5,25}$/.test(process.env.CHANGELOG_PING_ROLE_ID || '') ? process.env.CHANGELOG_PING_ROLE_ID : null;
  let ping = role && row.webhook_status !== 'posted';
  try {
    for (const embeds of releaseMessages(releaseView(row))) {
      await send(url, {
        username: 'Bloo Updates', avatar_url: process.env.BLOO_PFP_URL || `${SITE()}/assets/bloo-pfp.png`, embeds,
        content: ping ? `<@&${role}>` : undefined,
        allowed_mentions: { roles: ping ? [role] : [] }, // no `parse`: Fluxer refuses it alongside `roles`
      });
      ping = false;
    }
    q.hook.run('posted', null, Date.now(), row.id);
    return { ok: true, status: 'posted' };
  } catch (e) {
    q.hook.run('failed', String(e.message).slice(0, 300), null, row.id);
    return { ok: false, status: 'failed', error: e.message };
  }
}

export async function testWebhook() {
  const url = getWebhookUrl();
  if (!url) throw new ChangelogError('No changelog webhook is set.');
  await send(url, { username: 'Bloo Updates', avatar_url: process.env.BLOO_PFP_URL || `${SITE()}/assets/bloo-pfp.png`, embeds: [{ title: 'Changelog webhook connected', description: 'New Bloo releases will be posted here.', color: COLOR }] });
  return { ok: true };
}
