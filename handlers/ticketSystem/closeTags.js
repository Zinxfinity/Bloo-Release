// ─── Ticket close tags ────────────────────────────────────────────────────────
// `b!close re Sorted, thanks` closes the ticket as Resolved. A tag is one word
// in front of the reason; when the first word isn't a tag it's just part of
// the reason, as before. Four come ready-made and each server can add its own,
// rename the ready-made ones, or remove them (b!ticket closetag, or the
// dashboard's ticket settings). Added 2026-11-24.
//
// The tag's name is saved on the ticket when it closes (ticket_cases.close_tag),
// so renaming or removing a tag later leaves old tickets as they were.
import db from '../../db.js';

export const DEFAULT_CLOSE_TAGS = [
  { tag: 're', label: 'Resolved' },
  { tag: 'dup', label: 'Duplicate' },
  { tag: 'nr', label: 'No response' },
  { tag: 'inv', label: 'Invalid' },
];
export const MAX_CUSTOM_TAGS = 20;
export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,11}$/;
export const MAX_LABEL = 32;

// hidden = 1 marks a ready-made tag the server removed.
db.exec(`
  CREATE TABLE IF NOT EXISTS ticket_close_tags (
    guild_id TEXT NOT NULL,
    tag      TEXT NOT NULL,
    label    TEXT,
    hidden   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, tag)
  );
`);
try { db.exec('ALTER TABLE ticket_cases ADD COLUMN close_tag TEXT'); } catch { /* already there, or ticket_cases not made yet (schema.js adds it too) */ }

const q = {
  rows: db.prepare('SELECT tag, label, hidden FROM ticket_close_tags WHERE guild_id = ?'),
  upsert: db.prepare(`INSERT INTO ticket_close_tags (guild_id, tag, label, hidden) VALUES (?, ?, ?, ?)
    ON CONFLICT(guild_id, tag) DO UPDATE SET label = excluded.label, hidden = excluded.hidden`),
  remove: db.prepare('DELETE FROM ticket_close_tags WHERE guild_id = ? AND tag = ?'),
};

const isDefault = tag => DEFAULT_CLOSE_TAGS.some(d => d.tag === tag);
const cleanLabel = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);

// Every tag this server can use: the ready-made ones (renamed if the server
// renamed them, gone if it removed them) then its own, in the order made.
export function listCloseTags(guildId) {
  const rows = q.rows.all(guildId);
  const byTag = new Map(rows.map(r => [r.tag, r]));
  const out = [];
  for (const d of DEFAULT_CLOSE_TAGS) {
    const r = byTag.get(d.tag);
    if (r?.hidden) continue;
    out.push({ tag: d.tag, label: r?.label || d.label, builtin: true });
  }
  for (const r of rows) if (!isDefault(r.tag) && !r.hidden) out.push({ tag: r.tag, label: r.label || r.tag, builtin: false });
  return out;
}

export class CloseTagError extends Error {}

// Add a tag, or rename one (ready-made included). Returns the saved tag.
export function setCloseTag(guildId, tag, label) {
  const key = String(tag ?? '').toLowerCase();
  if (!TAG_RE.test(key)) throw new CloseTagError('A tag is one short word: letters, numbers or dashes, up to 12 characters.');
  const name = cleanLabel(label);
  if (!name) throw new CloseTagError('Give the tag a name, for example `Resolved`.');
  const existing = listCloseTags(guildId);
  if (!isDefault(key) && !existing.some(t => t.tag === key) && existing.filter(t => !t.builtin).length >= MAX_CUSTOM_TAGS)
    throw new CloseTagError(`A server can have up to ${MAX_CUSTOM_TAGS} tags of its own.`);
  q.upsert.run(guildId, key, name, 0);
  return { tag: key, label: name, builtin: isDefault(key) };
}

// Remove a tag. A ready-made one is hidden so it can come back with
// setCloseTag; the server's own is deleted. False when there was no such tag.
export function removeCloseTag(guildId, tag) {
  const key = String(tag ?? '').toLowerCase();
  if (!listCloseTags(guildId).some(t => t.tag === key)) return false;
  if (isDefault(key)) q.upsert.run(guildId, key, null, 1);
  else q.remove.run(guildId, key);
  return true;
}

// Ready-made tags back as they came (renames and removals undone).
export function resetDefaultCloseTags(guildId) {
  for (const d of DEFAULT_CLOSE_TAGS) q.remove.run(guildId, d.tag);
}

// The first word of a close command, when it's a tag (by its short word or
// its name, any case): { tag, words left over }. Otherwise no tag and the
// words are untouched. A name of several words ("No response") only matches
// by its short word.
export function takeCloseTag(guildId, words) {
  const first = String(words?.[0] ?? '').toLowerCase();
  if (!first) return { tag: null, rest: words ?? [] };
  const hit = listCloseTags(guildId).find(t => t.tag === first || t.label.toLowerCase() === first);
  return hit ? { tag: hit, rest: words.slice(1) } : { tag: null, rest: words };
}

export const closeTagsHelp = (guildId, prefix = 'b!') => {
  const tags = listCloseTags(guildId);
  return tags.length
    ? `${tags.map(t => `\`${t.tag}\` ${t.label}`).join(' · ')}\n-# \`${prefix}close re Sorted, thanks\` closes as ${tags[0].label}.`
    : `No close tags. Add one with \`${prefix}ticket closetag add <word> <name>\`.`;
};
