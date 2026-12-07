// ============================================================
//  handlers/configHistory.js
//
//  Settings change history with undo. A change is one save of one settings
//  area (config/configAreas.js): which server, who, when, and the old and
//  new value of every column that changed. Nothing else is stored.
//
//  Kept for HISTORY_DAYS (30) days, then pruned along with the dashboard's
//  own action log (dashboard_audit_log). The privacy page states this.
//
//  Undo puts the old values back, but only while the values it would
//  overwrite are still the ones this change wrote. If someone changed the
//  same thing again since, undo says so instead of silently discarding the
//  newer change. Undoing is itself recorded (source 'revert').
// ============================================================

import {
  areaById, readArea, diffArea, hintsFor, valuesEqual,
  writeRowCols, deleteRow, insertListRow, getListRow, updateListRow, deleteListRow,
} from './configAreas.js';

export const HISTORY_DAYS = 30;
const MAX_DIFF_BYTES = 200_000;

const ready = new WeakSet();
function ensureTable(db) {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS config_changes (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id     TEXT    NOT NULL,
      actor_id     TEXT    NOT NULL,
      source       TEXT    NOT NULL DEFAULT 'dashboard',
      area         TEXT    NOT NULL,
      diff         TEXT    NOT NULL,
      undoable     INTEGER NOT NULL DEFAULT 1,
      revert_of    INTEGER,
      reverted_by  TEXT,
      reverted_at  INTEGER,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_config_changes_guild ON config_changes (guild_id, created_at DESC);
  `);
  ready.add(db);
}

// Any process that uses the history also keeps it to 30 days, at most every
// 6 hours. The dashboard prunes on its own schedule too; a self-hosted copy
// without the dashboard relies on this.
const lastPrune = new WeakMap();
function maybePrune(db) {
  const at = lastPrune.get(db) ?? 0;
  if (Date.now() - at < 6 * 60 * 60_000) return;
  lastPrune.set(db, Date.now());
  try { pruneHistory(db); } catch { /* a prune can wait for next time */ }
}

const now = () => Math.floor(Date.now() / 1000);

function hasRowChanges(diff) {
  return (diff?.added?.length ?? 0) + (diff?.removed?.length ?? 0) > 0;
}

function canUndo(area, diff) {
  if (!area?.undo) return false;
  if (area.undo === 'changes' && hasRowChanges(diff)) return false;
  return true;
}

// Records a change and returns { id, undoable, commands }, or null when the
// save didn't change anything in that area.
export function recordChange(db, { guildId, actorId, areaId, before, after, source = 'dashboard', revertOf = null, prefix }) {
  ensureTable(db);
  maybePrune(db);
  const area = areaById(areaId);
  if (!area) return null;
  const diff = diffArea(area, before, after);
  if (!diff) return null;
  let json = JSON.stringify(diff);
  let undoable = canUndo(area, diff);
  if (json.length > MAX_DIFF_BYTES) {
    // A huge save (a bulk upload): keep the fact, not the values.
    json = JSON.stringify({ summary: true, added: diff.added?.length ?? 0, removed: diff.removed?.length ?? 0, changed: Object.keys(diff.changed ?? {}).length || diff.changed?.length || 0 });
    undoable = false;
  }
  const info = db.prepare(`
    INSERT INTO config_changes (guild_id, actor_id, source, area, diff, undoable, revert_of, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(guildId, String(actorId), source, area.id, json, undoable ? 1 : 0, revertOf, now());
  return { id: Number(info.lastInsertRowid), undoable, commands: hintsFor(area, diff, after, { prefix }) };
}

function parse(row) {
  if (!row) return null;
  let diff = null;
  try { diff = JSON.parse(row.diff); } catch { /* old or damaged row */ }
  const area = areaById(row.area);
  return {
    id: row.id, guild_id: row.guild_id, actor_id: row.actor_id, source: row.source,
    area: row.area, area_label: area?.label ?? row.area, page: area?.page ?? null,
    // Which columns hold channel or role IDs, so a page can show names.
    ref_cols: Object.fromEntries((area?.refs ?? []).map(r => [r.col, r.kind])),
    diff, revert_of: row.revert_of, reverted_by: row.reverted_by, reverted_at: row.reverted_at,
    created_at: row.created_at,
    can_undo: !!row.undoable && !row.reverted_at && !!diff && !diff.summary,
  };
}

export function getChange(db, guildId, id) {
  ensureTable(db);
  return parse(db.prepare('SELECT * FROM config_changes WHERE guild_id = ? AND id = ?').get(guildId, id));
}

// Newest first. beforeId pages backwards.
export function listChanges(db, guildId, { area = null, actorId = null, beforeId = null, limit = 50 } = {}) {
  ensureTable(db);
  maybePrune(db);
  const where = ['guild_id = ?'], args = [guildId];
  if (area) { where.push('area = ?'); args.push(area); }
  if (actorId) { where.push('actor_id = ?'); args.push(actorId); }
  if (beforeId) { where.push('id < ?'); args.push(beforeId); }
  const rows = db.prepare(`SELECT * FROM config_changes WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
    .all(...args, Math.min(200, Math.max(1, limit)));
  return rows.map(parse);
}

// Changes with an id above afterId, oldest first, for the live activity feed.
export function changesSince(db, guildId, afterId, limit = 50) {
  ensureTable(db);
  return db.prepare('SELECT * FROM config_changes WHERE guild_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
    .all(guildId, afterId, limit).map(parse);
}

export class UndoError extends Error {
  constructor(message, code = 'refused') { super(message); this.code = code; }
}

// Reverts one change. Throws UndoError with a message for the person when it
// can't. Returns the new 'revert' change ({ id, ... }) on success.
export function revertChange(db, { guildId, changeId, actorId, prefix }) {
  ensureTable(db);
  const change = getChange(db, guildId, changeId);
  if (!change) throw new UndoError('That change is not in this server\'s history (it may be older than 30 days).', 'not_found');
  if (change.reverted_at) throw new UndoError('That change was already undone.', 'already');
  const area = areaById(change.area);
  if (!area || !change.can_undo) throw new UndoError('This kind of change can\'t be undone from here.', 'not_undoable');
  const diff = change.diff;

  const run = db.transaction(() => {
    const before = readArea(db, area, guildId);
    const stale = () => new UndoError('This was changed again since, so undoing it would also throw away the newer change. Undo the newer change first.', 'conflict');

    if (area.shape === 'row') {
      for (const [col, [, n]] of Object.entries(diff.changed ?? {})) {
        if (!valuesEqual(before?.[col] ?? null, n)) throw stale();
      }
      if (diff.created) deleteRow(db, area, guildId);
      else writeRowCols(db, area, guildId, Object.fromEntries(Object.entries(diff.changed).map(([c, [o]]) => [c, o])));
    } else {
      for (const r of diff.added ?? []) {
        const pk = Object.fromEntries(area.pk.map(c => [c, r[c]]));
        const cur = getListRow(db, area, guildId, pk);
        if (!cur) continue; // already gone, nothing to remove
        const skip = new Set(['guild_id', ...(area.skip ?? [])]);
        for (const c of Object.keys(r)) if (!skip.has(c) && !valuesEqual(cur[c] ?? null, r[c] ?? null)) throw stale();
        deleteListRow(db, area, guildId, pk);
      }
      for (const r of diff.removed ?? []) {
        const pk = Object.fromEntries(area.pk.map(c => [c, r[c]]));
        if (getListRow(db, area, guildId, pk)) throw stale();
        insertListRow(db, area, guildId, r);
      }
      for (const ch of diff.changed ?? []) {
        const cur = getListRow(db, area, guildId, ch.pk);
        if (!cur) throw stale();
        for (const [col, [, n]] of Object.entries(ch.cols)) if (!valuesEqual(cur[col] ?? null, n)) throw stale();
        updateListRow(db, area, guildId, ch.pk, Object.fromEntries(Object.entries(ch.cols).map(([c, [o]]) => [c, o])));
      }
    }

    const after = readArea(db, area, guildId);
    const rec = recordChange(db, { guildId, actorId, areaId: area.id, before, after, source: 'revert', revertOf: change.id, prefix });
    db.prepare('UPDATE config_changes SET reverted_by = ?, reverted_at = ? WHERE id = ?').run(String(actorId), now(), change.id);
    return rec;
  });
  return run();
}

// Deletes history older than HISTORY_DAYS, plus the dashboard action log
// (same retention). Returns how many rows went.
export function pruneHistory(db) {
  ensureTable(db);
  const cutoff = now() - HISTORY_DAYS * 86400;
  let removed = db.prepare('DELETE FROM config_changes WHERE created_at < ?').run(cutoff).changes;
  try { removed += db.prepare('DELETE FROM dashboard_audit_log WHERE created_at < ?').run(cutoff).changes; } catch { /* table made by the dashboard */ }
  return removed;
}

// Readable "old → new" lines for a change, for b!changes and the history page.
export function describeChange(change, { max = 6 } = {}) {
  const d = change?.diff;
  if (!d) return [];
  if (d.summary) return [`${d.added} added, ${d.removed} removed, ${d.changed} changed (too large to keep the values)`];
  const refs = change.ref_cols ?? {};
  // Channel and role IDs become chat mentions, which render as names.
  const show = (v, col) => {
    if (v == null || v === '') return 'nothing';
    const kind = refs[col];
    if (kind) {
      const ids = String(v).match(/\d{5,25}/g) ?? [];
      if (ids.length) return ids.slice(0, 5).map(id => kind === 'role' ? `<@&${id}>` : `<#${id}>`).join(', ');
    }
    return String(v).length > 60 ? `${String(v).slice(0, 57)}...` : String(v);
  };
  const name = c => String(c).replace(/_id$/, '').replace(/_/g, ' ');
  const row = r => Object.entries(r).filter(([k, v]) => k !== 'guild_id' && v != null && v !== '').slice(0, 3)
    .map(([k, v]) => `${name(k)} ${show(v, k)}`).join(', ');
  const lines = [];
  if (d.changed && !Array.isArray(d.changed)) {
    for (const [c, [o, n]] of Object.entries(d.changed)) lines.push(`${name(c)}: ${show(o, c)} → ${show(n, c)}`);
  } else {
    for (const r of d.added ?? []) lines.push(`added ${row(r)}`);
    for (const r of d.removed ?? []) lines.push(`removed ${row(r)}`);
    for (const ch of d.changed ?? []) for (const [c, [o, n]] of Object.entries(ch.cols)) lines.push(`${name(c)}: ${show(o, c)} → ${show(n, c)}`);
  }
  return lines.length > max ? [...lines.slice(0, max), `and ${lines.length - max} more`] : lines;
}
