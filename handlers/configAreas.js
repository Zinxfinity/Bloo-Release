// ============================================================
//  handlers/configAreas.js
//
//  Reading, comparing and writing the settings areas described in
//  config/configAreas.js. Used by change history, the health check and
//  settings export/import, in both the bot and the dashboard process.
//  Every function takes the database handle, so it works with either
//  process's connection to the same bot.db.
// ============================================================

import { AREAS, areaById } from '../config/configAreas.js';

export { AREAS, areaById };

const SNOWFLAKE = /^\d{5,25}$/;

// ── Table columns ────────────────────────────────────────────
const columnCache = new Map(); // table -> string[] (empty when the table doesn't exist)
export function columnsOf(db, table) {
  if (!columnCache.has(table)) {
    let cols = [];
    try { cols = db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all().map(c => c.name); } catch { /* no table */ }
    // A table created later (the bot adds some at startup) gets looked up again.
    if (!cols.length) return cols;
    columnCache.set(table, cols);
  }
  return columnCache.get(table);
}

const q = name => `"${String(name).replace(/"/g, '""')}"`;

// ── Reading ──────────────────────────────────────────────────
// Row areas: the row or null. List areas: an array of rows.
export function readArea(db, area, guildId) {
  const cols = columnsOf(db, area.table);
  if (!cols.length) return area.shape === 'row' ? null : [];
  try {
    if (area.shape === 'row') return db.prepare(`SELECT * FROM ${q(area.table)} WHERE guild_id = ?`).get(guildId) ?? null;
    const order = (area.pk ?? []).filter(c => cols.includes(c)).map(q).join(', ') || 'rowid';
    return db.prepare(`SELECT * FROM ${q(area.table)} WHERE guild_id = ? ORDER BY ${order}`).all(guildId);
  } catch {
    return area.shape === 'row' ? null : [];
  }
}

// ── Comparing ────────────────────────────────────────────────
const same = (a, b) => (a ?? null) === (b ?? null) || String(a ?? '') === String(b ?? '') && a != null && b != null;
const ignored = area => new Set(['guild_id', ...(area.skip ?? [])]);
export const rowKey = (area, row) => (area.pk ?? []).map(c => String(row?.[c] ?? '')).join('\u0000');
const pkOf = (area, row) => Object.fromEntries((area.pk ?? []).map(c => [c, row[c]]));

// Row areas: { changed: { col: [old, new] } }.
// List areas: { added: [row], removed: [row], changed: [{ pk, cols: { col: [old, new] } }] }.
// Returns null when nothing changed.
export function diffArea(area, before, after) {
  const skip = ignored(area);
  if (area.shape === 'row') {
    const cols = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
    const changed = {};
    for (const c of cols) {
      if (skip.has(c)) continue;
      const o = before?.[c] ?? null, n = after?.[c] ?? null;
      if (!same(o, n)) changed[c] = [o, n];
    }
    if (!Object.keys(changed).length) return null;
    return { changed, created: !before && !!after, deleted: !!before && !after };
  }
  const was = new Map((before ?? []).map(r => [rowKey(area, r), r]));
  const now = new Map((after ?? []).map(r => [rowKey(area, r), r]));
  const added = [], removed = [], changed = [];
  for (const [k, r] of now) if (!was.has(k)) added.push(r);
  for (const [k, r] of was) {
    if (!now.has(k)) { removed.push(r); continue; }
    const n = now.get(k), cols = {};
    for (const c of Object.keys({ ...r, ...n })) if (!skip.has(c) && !same(r[c], n[c])) cols[c] = [r[c] ?? null, n[c] ?? null];
    if (Object.keys(cols).length) changed.push({ pk: pkOf(area, r), cols });
  }
  if (!added.length && !removed.length && !changed.length) return null;
  return { added, removed, changed };
}

// ── Fluxer IDs inside a row ──────────────────────────────────
export function parseIdList(value) {
  if (value == null || value === '') return [];
  let items;
  if (Array.isArray(value)) items = value;
  else {
    const s = String(value).trim();
    if (s.startsWith('[')) { try { items = JSON.parse(s); } catch { items = []; } }
    else items = s.split(/[\s,]+/);
  }
  return (Array.isArray(items) ? items : []).map(x => String(x).trim()).filter(x => SNOWFLAKE.test(x));
}

// Writes a list back in the format it was stored in (JSON array or "a, b").
export function formatIdList(original, ids) {
  if (Array.isArray(original)) return ids;
  const s = String(original ?? '').trim();
  if (!s || s.startsWith('[')) return JSON.stringify(ids);
  return ids.join(', ');
}

// [{ col, kind, id }] for every ID reference in a row.
export function refsOf(area, row) {
  if (!row) return [];
  const out = [];
  for (const ref of area.refs ?? []) {
    if (ref.when && !ref.when(row)) continue;
    const v = row[ref.col];
    const ids = ref.list ? parseIdList(v) : (v != null && SNOWFLAKE.test(String(v)) ? [String(v)] : []);
    for (const id of ids) out.push({ col: ref.col, kind: ref.kind, id });
  }
  return out;
}

// ── Writing ──────────────────────────────────────────────────
// Replaces the columns given for one row area row (creating the row first).
export function writeRowCols(db, area, guildId, values) {
  const cols = columnsOf(db, area.table);
  const entries = Object.entries(values).filter(([c]) => cols.includes(c) && c !== 'guild_id');
  db.prepare(`INSERT OR IGNORE INTO ${q(area.table)} (guild_id) VALUES (?)`).run(guildId);
  if (!entries.length) return;
  db.prepare(`UPDATE ${q(area.table)} SET ${entries.map(([c]) => `${q(c)} = ?`).join(', ')} WHERE guild_id = ?`)
    .run(...entries.map(([, v]) => v), guildId);
}

export function deleteRow(db, area, guildId) {
  db.prepare(`DELETE FROM ${q(area.table)} WHERE guild_id = ?`).run(guildId);
}

export function insertListRow(db, area, guildId, row) {
  const cols = columnsOf(db, area.table);
  const entries = Object.entries({ ...row, guild_id: guildId }).filter(([c]) => cols.includes(c));
  db.prepare(`INSERT OR REPLACE INTO ${q(area.table)} (${entries.map(([c]) => q(c)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`)
    .run(...entries.map(([, v]) => v));
}

const pkWhere = (area, pk) => (area.pk ?? []).map(c => `${q(c)} = ?`).join(' AND ');

export function getListRow(db, area, guildId, pk) {
  return db.prepare(`SELECT * FROM ${q(area.table)} WHERE guild_id = ? AND ${pkWhere(area, pk)}`)
    .get(guildId, ...(area.pk ?? []).map(c => pk[c])) ?? null;
}

export function updateListRow(db, area, guildId, pk, values) {
  const cols = columnsOf(db, area.table);
  const entries = Object.entries(values).filter(([c]) => cols.includes(c) && c !== 'guild_id');
  if (!entries.length) return;
  db.prepare(`UPDATE ${q(area.table)} SET ${entries.map(([c]) => `${q(c)} = ?`).join(', ')} WHERE guild_id = ? AND ${pkWhere(area, pk)}`)
    .run(...entries.map(([, v]) => v), guildId, ...(area.pk ?? []).map(c => pk[c]));
}

export function deleteListRow(db, area, guildId, pk) {
  db.prepare(`DELETE FROM ${q(area.table)} WHERE guild_id = ? AND ${pkWhere(area, pk)}`)
    .run(guildId, ...(area.pk ?? []).map(c => pk[c]));
}

export const valuesEqual = same;

// ── "Same in chat" hints ─────────────────────────────────────
// ctx: { prefix }. Mentions are written as chat mentions (<#id>, <@&id>), which
// work when pasted into Fluxer; the dashboard shows them as names.
export function hintsFor(area, diff, after, ctx = {}) {
  if (!diff) return [];
  const p = ctx.prefix || 'b!';
  const c = { ch: id => `<#${id}>`, role: id => `<@&${id}>` };
  const out = [];
  const push = s => { if (s) out.push(String(s).replaceAll('{p}', p)); };
  if (area.shape === 'row') {
    for (const [col, [, n]] of Object.entries(diff.changed ?? {})) {
      const fn = area.hints?.[col];
      if (fn) try { push(fn(n, after ?? {}, c)); } catch { /* a hint is a nicety */ }
    }
  } else {
    const h = area.listHints ?? {};
    for (const r of diff.added ?? []) if (h.added) try { push(h.added(r, c)); } catch { /* ignore */ }
    for (const r of diff.removed ?? []) if (h.removed) try { push(h.removed(r, c)); } catch { /* ignore */ }
    const now = new Map((after ?? []).map(r => [rowKey(area, r), r]));
    for (const ch of diff.changed ?? []) {
      const row = now.get(rowKey(area, ch.pk));
      if (h.changed && row) try { push(h.changed(row, c)); } catch { /* ignore */ }
    }
  }
  return [...new Set(out)].slice(0, 6);
}
