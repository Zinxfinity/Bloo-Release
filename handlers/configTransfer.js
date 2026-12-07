// ============================================================
//  handlers/configTransfer.js
//
//  Copying a server's setup to another server: export to a JSON file,
//  preview an import, apply it. Used by the dashboard's Copy Settings page
//  and b!config export / import.
//
//  Only areas marked exportable in config/configAreas.js travel. Channel,
//  category and role IDs mean nothing in another server, so an export swaps
//  each for its name ({ "$ref": "channel", "name": "mod-log" }) and an import
//  looks the name up in the target server. A name with no match is reported
//  in the preview: that setting keeps its current value, and a list entry
//  that depends on it is left out. Timestamps, counters, who-did-it columns,
//  posted message IDs, uploads and user IDs are never exported.
//
//  An import replaces each chosen area as a whole (a list area's entries are
//  swapped for the imported ones) and is recorded per area in the change
//  history (source 'import'), so it can be undone like any other save.
// ============================================================

import { AREAS, areaById, readArea, diffArea, columnsOf, parseIdList, formatIdList,
  writeRowCols, insertListRow } from './configAreas.js';
import { recordChange } from './configHistory.js';

export const EXPORT_VERSION = 1;
export const MAX_IMPORT_BYTES = 1_000_000;
export const exportableAreas = () => AREAS.filter(a => a.exportable);

const CATEGORY = 4;
const SERIAL_PK = new Set(['id']); // autoincrement keys: never exported, made fresh on import

const dropCols = area => new Set(['guild_id', ...(area.skip ?? []), ...(area.noExport ?? []),
  ...((area.pk ?? []).filter(c => SERIAL_PK.has(c)))]);

function refSpec(area, col) {
  return (area.refs ?? []).find(r => r.col === col) ?? null;
}

// ── Export ──────────────────────────────────────────────────
// meta: { channels: [{ id, name, type }], roles: [{ id, name }] }
export function exportConfig(db, guildId, meta, { areaIds = null, sourceName = null } = {}) {
  const chans = new Map(meta.channels.map(c => [String(c.id), c]));
  const roles = new Map(meta.roles.map(r => [String(r.id), r]));
  const toRef = (kind, id) => {
    if (kind === 'role') { const r = roles.get(String(id)); return { $ref: 'role', name: r?.name ?? null }; }
    const c = chans.get(String(id));
    return { $ref: kind, name: c?.name ?? null, type: c?.type ?? null };
  };
  const areas = {};
  for (const area of exportableAreas()) {
    if (areaIds && !areaIds.includes(area.id)) continue;
    const drop = dropCols(area);
    const data = readArea(db, area, guildId);
    const rows = area.shape === 'row' ? (data ? [data] : []) : data;
    if (!rows.length) continue;
    const out = rows.map(row => {
      const o = {};
      for (const [col, v] of Object.entries(row)) {
        if (drop.has(col)) continue;
        const spec = refSpec(area, col);
        if (spec && (!spec.when || spec.when(row)) && v != null && v !== '') {
          if (spec.list) o[col] = { $list: parseIdList(v).map(id => toRef(spec.kind, id)), $fmt: String(v).trim().startsWith('[') ? 'json' : 'csv' };
          else o[col] = toRef(spec.kind, v);
        } else o[col] = v;
      }
      return o;
    });
    areas[area.id] = area.shape === 'row' ? out[0] : out;
  }
  return { bloo_settings: EXPORT_VERSION, exported_at: new Date().toISOString(), source: sourceName ? { name: sourceName } : null, areas };
}

// ── Import ──────────────────────────────────────────────────
export class ImportError extends Error {}

export function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ImportError('That isn\'t a Bloo settings file.');
  if (payload.bloo_settings !== EXPORT_VERSION) throw new ImportError('That isn\'t a Bloo settings file, or it was made by a newer Bloo.');
  if (!payload.areas || typeof payload.areas !== 'object') throw new ImportError('The settings file has no settings in it.');
}

function resolver(meta) {
  const byName = (list, name) => {
    const n = String(name ?? '').toLowerCase();
    return list.find(x => String(x.name ?? '').toLowerCase() === n) ?? null;
  };
  return (ref, guildId) => {
    if (!ref || typeof ref !== 'object' || !ref.name) return null;
    if (ref.$ref === 'role') {
      const r = byName(meta.roles.filter(r => String(r.id) !== String(guildId)), ref.name);
      return r ? String(r.id) : null;
    }
    const wantCategory = ref.$ref === 'category';
    const c = byName(meta.channels.filter(c => (c.type === CATEGORY) === wantCategory), ref.name);
    return c ? String(c.id) : null;
  };
}

// Turns one exported area into rows for this server. Returns
// { rows, unmatched: [text], dropped: n }.
function translateArea(db, area, guildId, data, meta, resolve) {
  const cols = new Set(columnsOf(db, area.table));
  const drop = dropCols(area);
  const unmatched = [];
  let dropped = 0;
  const list = area.shape === 'row' ? [data] : (Array.isArray(data) ? data : []);
  const rows = [];
  for (const src of list.slice(0, 500)) {
    if (!src || typeof src !== 'object') continue;
    const row = {};
    let keep = true;
    for (const [col, v] of Object.entries(src)) {
      if (!cols.has(col) || drop.has(col)) continue;
      const spec = refSpec(area, col);
      if (v && typeof v === 'object' && Array.isArray(v.$list)) {
        const ids = [];
        for (const ref of v.$list) {
          const id = resolve(ref, guildId);
          if (id) ids.push(id); else if (ref?.name) unmatched.push(`${ref.$ref === 'role' ? '@' : '#'}${ref.name}`);
        }
        row[col] = formatIdList(v.$fmt === 'csv' ? 'x' : '[]', ids);
      } else if (v && typeof v === 'object' && '$ref' in v) {
        const id = resolve(v, guildId);
        if (id) row[col] = id;
        else {
          if (v.name) unmatched.push(`${v.$ref === 'role' ? '@' : '#'}${v.name}`);
          // A list entry that hangs on this ID (its key, or the channel or
          // role it's for) can't come along; an optional extra stays empty.
          if (area.shape === 'list' && ((area.pk ?? []).includes(col) || ['channel_id', 'role_id', 'category_id'].includes(col))) { keep = false; break; }
          if (area.shape === 'list') row[col] = null;
        }
      } else if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
        if (spec && (!spec.when || spec.when(src)) && v !== null) continue; // a bare ID from another server: never trust it
        row[col] = typeof v === 'boolean' ? (v ? 1 : 0) : v;
      }
    }
    if (!keep) { dropped++; continue; }
    if (area.shape === 'list' && (area.pk ?? []).some(c => !SERIAL_PK.has(c) && row[c] == null)) { dropped++; continue; }
    rows.push(row);
  }
  return { rows, unmatched: [...new Set(unmatched)], dropped };
}

// What an import would change, without changing anything.
// Returns [{ id, label, before, after, diff, unmatched, dropped }].
export function planImport(db, guildId, meta, payload, areaIds = null) {
  validatePayload(payload);
  const resolve = resolver(meta);
  const out = [];
  for (const [id, data] of Object.entries(payload.areas)) {
    const area = areaById(id);
    if (!area?.exportable) continue;
    if (areaIds && !areaIds.includes(id)) continue;
    if (!columnsOf(db, area.table).length) continue;
    const before = readArea(db, area, guildId);
    const { rows, unmatched, dropped } = translateArea(db, area, guildId, data, meta, resolve);
    let after;
    if (area.shape === 'row') after = rows[0] ? { ...(before ?? { guild_id: guildId }), ...rows[0], guild_id: guildId } : before;
    else after = rows.map(r => ({ guild_id: guildId, ...r }));
    // Serial keys aren't known until insert; compare list areas by content.
    const diff = diffArea(area, before, area.shape === 'list' && area.pk?.some(c => SERIAL_PK.has(c))
      ? after.map((r, i) => ({ ...r, id: `new-${i}` })) : after);
    out.push({ id, label: area.label, before, after, diff, unmatched, dropped });
  }
  return out;
}

// Applies the areas chosen, in one transaction. Returns the plan entries
// applied, each with its change id.
export function applyImport(db, guildId, meta, payload, areaIds, { actorId, prefix } = {}) {
  const plan = planImport(db, guildId, meta, payload, areaIds).filter(p => p.diff);
  const run = db.transaction(() => {
    for (const p of plan) {
      const area = areaById(p.id);
      if (area.shape === 'row') {
        const vals = Object.fromEntries(Object.entries(p.after ?? {}).filter(([c]) => c !== 'guild_id'));
        writeRowCols(db, area, guildId, vals);
      } else {
        db.prepare(`DELETE FROM "${area.table}" WHERE guild_id = ?`).run(guildId);
        for (const r of p.after) {
          const row = { ...r };
          for (const c of area.pk ?? []) if (SERIAL_PK.has(c)) delete row[c];
          insertListRow(db, area, guildId, row);
        }
      }
      const rec = recordChange(db, { guildId, actorId, areaId: area.id, before: p.before, after: readArea(db, area, guildId), source: 'import', prefix });
      p.changeId = rec?.id ?? null;
      p.undoable = !!rec?.undoable;
    }
  });
  run();
  return plan;
}

// A short summary of a plan entry for people: "3 settings change", etc.
export function summarizePlan(p) {
  const d = p.diff;
  if (!d) return 'Already the same';
  if (d.changed && !Array.isArray(d.changed)) {
    const n = Object.keys(d.changed).length;
    return `${n} ${n === 1 ? 'setting changes' : 'settings change'}`;
  }
  const parts = [];
  if (d.added?.length) parts.push(`${d.added.length} added`);
  if (d.removed?.length) parts.push(`${d.removed.length} removed`);
  if (d.changed?.length) parts.push(`${d.changed.length} changed`);
  return parts.join(', ');
}

// ── Starter templates (config/templates/*.json) ──────────────
// Ready-made settings files for common kinds of server. They're ordinary
// settings files with a "template" block, imported the same way, so channel
// names like #mod-log are matched in the server and anything missing is
// listed before applying.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const TEMPLATE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'templates');
let templateCache = null;

function loadTemplates() {
  if (templateCache) return templateCache;
  const out = new Map();
  try {
    for (const f of readdirSync(TEMPLATE_DIR).filter(f => f.endsWith('.json')).sort()) {
      try {
        const t = JSON.parse(readFileSync(join(TEMPLATE_DIR, f), 'utf8'));
        if (t?.template?.id && t.bloo_settings === EXPORT_VERSION) out.set(t.template.id, t);
      } catch { /* a broken template file is skipped */ }
    }
  } catch { /* no templates folder */ }
  templateCache = out;
  return out;
}

export const listTemplates = () => [...loadTemplates().values()].map(t => ({ id: t.template.id, name: t.template.name, description: t.template.description, areas: Object.keys(t.areas) }));

export function getTemplate(id) {
  const key = String(id ?? '').toLowerCase().trim();
  const all = loadTemplates();
  return all.get(key) ?? [...all.values()].find(t => t.template.name.toLowerCase().startsWith(key)) ?? null;
}
