// ============================================================
//  handlers/guildHealth.js
//
//  The server health check behind the dashboard's Health page and b!health.
//  It looks for setup that is quietly broken and says how to fix each one:
//    - settings pointing at a channel, category or role that was deleted
//    - roles Bloo hands out that sit at or above Bloo's own highest role
//    - permissions Bloo is missing for features that are turned on
//    - output channels Bloo can't view or post in
//    - feeds paused after repeated failures, and roles Fluxer refused
//    - core features not set up yet (suggestions, not problems)
//
//  Reads come from config/configAreas.js, so a new settings area is checked
//  as soon as it's described there. Fluxer data comes in through
//  fetchHealthMeta(getJson, guildId), with getJson supplied by the caller:
//  the dashboard passes a fetch() wrapper, the bot passes client.rest.get.
//  Three requests (roles, channels, Bloo's member), cached for a minute.
// ============================================================

import { AREAS, readArea, refsOf } from './configAreas.js';
import { Permissions as P } from '../config/guildPermissions.js';

const CATEGORY = 4;
const ALL = (1n << 53n) - 1n;

// ── Fluxer data ─────────────────────────────────────────────
const metaCache = new Map(); // guildId -> { at, meta }
const META_MS = 60_000;

export async function fetchHealthMeta(getJson, guildId, { fresh = false } = {}) {
  const hit = metaCache.get(guildId);
  if (!fresh && hit && Date.now() - hit.at < META_MS) return hit.meta;
  const [roles, channels, me] = await Promise.all([
    getJson(`/guilds/${guildId}/roles`),
    getJson(`/guilds/${guildId}/channels`),
    getJson(`/guilds/${guildId}/members/@me`),
  ]);
  const meta = {
    roles: (Array.isArray(roles) ? roles : []).map(r => ({
      id: String(r.id), name: r.name, position: Number(r.position ?? 0), permissions: toBits(r.permissions),
    })),
    channels: (Array.isArray(channels) ? channels : []).map(c => ({
      id: String(c.id), name: c.name, type: c.type, parent_id: c.parent_id ?? null,
      overwrites: Array.isArray(c.permission_overwrites) ? c.permission_overwrites : null,
    })),
    botUserId: String(me?.user?.id ?? me?.id ?? ''),
    botRoleIds: (me?.roles ?? []).map(String),
  };
  metaCache.set(guildId, { at: Date.now(), meta });
  return meta;
}

function toBits(v) {
  try { return BigInt(v ?? 0); } catch { return 0n; }
}

// ── Permissions ─────────────────────────────────────────────
function basePerms(meta, guildId) {
  const everyone = meta.roles.find(r => r.id === guildId);
  let bits = everyone?.permissions ?? 0n;
  for (const id of meta.botRoleIds) bits |= meta.roles.find(r => r.id === id)?.permissions ?? 0n;
  return (bits & P.ADMINISTRATOR) ? ALL : bits;
}

// Channel permissions the usual way: @everyone overwrite, then the roles'
// overwrites together, then Bloo's own member overwrite. A category's
// overwrites only matter through the channel's own (synced) copy.
function channelPerms(meta, guildId, channel, base) {
  if (base === ALL) return ALL;
  if (!channel?.overwrites) return null; // Fluxer didn't say; don't guess
  let bits = base;
  const ow = channel.overwrites.map(o => ({ id: String(o.id), allow: toBits(o.allow), deny: toBits(o.deny), type: o.type }));
  const ev = ow.find(o => o.id === guildId);
  if (ev) bits = (bits & ~ev.deny) | ev.allow;
  let allow = 0n, deny = 0n;
  for (const o of ow) if (meta.botRoleIds.includes(o.id)) { allow |= o.allow; deny |= o.deny; }
  bits = (bits & ~deny) | allow;
  const mine = ow.find(o => o.id === meta.botUserId);
  if (mine) bits = (bits & ~mine.deny) | mine.allow;
  return bits;
}

const PERM_NAME = new Map([
  [P.MANAGE_ROLES, 'Manage Roles'], [P.MANAGE_MESSAGES, 'Manage Messages'], [P.BAN_MEMBERS, 'Ban Members'],
  [P.KICK_MEMBERS, 'Kick Members'], [P.MANAGE_CHANNELS, 'Manage Channels'], [P.MODERATE_MEMBERS, 'Timeout Members'],
  [P.VIEW_CHANNEL, 'View Channel'], [P.SEND_MESSAGES, 'Send Messages'], [P.EMBED_LINKS, 'Embed Links'],
]);

// ── The check ───────────────────────────────────────────────
const human = col => String(col).replace(/_id$/, '').replace(/_ids?$/, '').replace(/_/g, ' ');

// Which item a setting belongs to, so an issue can say "the Colours role
// menu, option 🔴 Red" instead of just "Role menu roles" (2026-11-25).
// Null for single-row areas, where the setting name is enough.
const NAME_COLS = ['name', 'title', 'label', 'trigger', 'keyword', 'option_label', 'emoji'];
const nameOf = row => NAME_COLS.map(c => row?.[c]).find(v => v != null && String(v).trim());
function whereOf(area, row, rowsBy) {
  if (area.shape === 'row') return null;
  if (area.id === 'role-menu-roles') {
    const menu = (rowsBy['role-menus'] ?? []).find(m => String(m.id) === String(row.menu_id));
    const menuName = menu ? (menu.name || menu.title) : null;
    const option = [row.emoji, row.label].filter(Boolean).join(' ');
    return `${menuName ? `the "${menuName}" role menu` : 'a role menu'}${option ? `, option ${option}` : ''}`;
  }
  const name = nameOf(row);
  return name ? `${area.label}: "${String(name).slice(0, 60)}"` : null;
}
const on = v => Number(v) === 1;

// Returns { issues: [{ severity, area, title, detail, page, command }], counts, checkedAt }.
// severity: 'error' (broken now), 'warn' (likely to break), 'info' (not set up yet).
export function runHealth(db, guildId, meta, { prefix = 'b!' } = {}) {
  const issues = [];
  const add = (severity, area, title, detail, page, command = null) => issues.push({ severity, area, title, detail, page, command });
  const channels = new Map(meta.channels.map(c => [c.id, c]));
  const roles = new Map(meta.roles.map(r => [r.id, r]));
  const base = basePerms(meta, guildId);
  const botTop = Math.max(0, ...meta.botRoleIds.map(id => roles.get(id)?.position ?? 0));
  const assigned = new Map(); // roleId -> label of the feature that hands it out
  const outputs = new Map();  // channelId -> label of what posts there
  const rowsBy = {};

  for (const area of AREAS) {
    const data = readArea(db, area, guildId);
    rowsBy[area.id] = data;
    const rows = area.shape === 'row' ? (data ? [data] : []) : data;
    const seen = new Set();
    for (const row of rows) {
      for (const ref of refsOf(area, row)) {
        const key = `${ref.col}:${ref.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const spec = (area.refs ?? []).find(r => r.col === ref.col);
        const where = whereOf(area, row, rowsBy);
        if (ref.kind === 'role') {
          if (!roles.has(ref.id)) {
            add('error', area.label, `A role used by ${where ?? area.label} was deleted`, `${where ? `In ${area.label}, the` : 'The'} ${human(ref.col)} setting points at a role that no longer exists (ID ${ref.id}), so that part does nothing. Pick another role or remove it.`, area.page);
          } else if ((area.assigns ?? []).includes(ref.col)) {
            assigned.set(ref.id, area.label);
          }
          continue;
        }
        const ch = channels.get(ref.id);
        if (!ch) {
          const what = ref.kind === 'category' ? 'category' : 'channel';
          add('error', area.label, `A ${what} used by ${where ?? area.label} was deleted`, `${where ? `In ${area.label}, the` : 'The'} ${human(ref.col)} setting points at a ${what} that no longer exists or Bloo can't see (ID ${ref.id}). Pick another ${what}, or give Bloo View Channel if it's still there.`, area.page);
          continue;
        }
        if (ref.kind === 'category' && ch.type !== CATEGORY) {
          add('warn', area.label, `${area.label} expects a category`, `The ${human(ref.col)} setting is #${ch.name}, which isn't a category.`, area.page);
        }
        // Single channel settings that aren't the row's own key are places Bloo posts.
        if (ref.kind === 'channel' && !spec?.list && !(area.pk ?? []).includes(ref.col)) outputs.set(ref.id, area.label);
      }
    }
  }

  // Roles Bloo hands out must sit below Bloo's highest role.
  for (const [roleId, label] of assigned) {
    const r = roles.get(roleId);
    // Administrator doesn't get round this: role order applies to everyone.
    if (r && r.position >= botTop) {
      add('error', label, `Bloo can't give out @${r.name}`, `${label} hands out @${r.name}, but it sits at or above Bloo's own highest role. Move Bloo's role above it in Server Settings → Roles.`, null);
    }
  }

  // Permissions for what's turned on.
  const need = new Map(); // bit -> Set of feature labels
  const want = (bit, label) => { if (!need.has(bit)) need.set(bit, new Set()); need.get(bit).add(label); };
  if (assigned.size) for (const label of new Set(assigned.values())) want(P.MANAGE_ROLES, label);
  const am = rowsBy.automod;
  if (am && on(am.enabled)) {
    want(P.MANAGE_MESSAGES, 'Automod');
    const acts = ['spam_action', 'caps_action', 'mention_action', 'emoji_action', 'invite_action'].map(c => am[c]);
    if (acts.includes('ban')) want(P.BAN_MEMBERS, 'Automod');
    if (acts.includes('kick')) want(P.KICK_MEMBERS, 'Automod');
    if (acts.includes('mute')) want(P.MODERATE_MEMBERS, 'Automod');
  }
  if (rowsBy.wordfilter && on(rowsBy.wordfilter.enabled)) want(P.MANAGE_MESSAGES, 'Word filter');
  const ar = rowsBy.antiraid;
  if (ar && on(ar.enabled)) {
    if (ar.action === 'ban') want(P.BAN_MEMBERS, 'Anti-raid');
    if (ar.action === 'kick') want(P.KICK_MEMBERS, 'Anti-raid');
  }
  if (rowsBy.tickets?.channel_id) want(P.MANAGE_CHANNELS, 'Tickets');
  for (const [bit, labels] of need) {
    if ((base & bit) !== bit) {
      add('error', [...labels][0], `Bloo is missing ${PERM_NAME.get(bit)}`, `${[...labels].join(', ')} ${labels.size > 1 ? 'need' : 'needs'} the ${PERM_NAME.get(bit)} permission, and none of Bloo's roles has it.`, null);
    }
  }

  // Places Bloo posts: it must see them, write there and send embeds.
  const POST = P.VIEW_CHANNEL | P.SEND_MESSAGES | P.EMBED_LINKS;
  for (const [chId, label] of outputs) {
    const ch = channels.get(chId);
    const bits = channelPerms(meta, guildId, ch, base);
    if (bits == null) continue;
    const missing = [P.VIEW_CHANNEL, P.SEND_MESSAGES, P.EMBED_LINKS].filter(b => (bits & b) !== b);
    if (missing.length && (bits & POST) !== POST) {
      add('error', label, `Bloo can't post in #${ch.name}`, `${label} posts in #${ch.name}, but Bloo is missing ${missing.map(b => PERM_NAME.get(b)).join(', ')} there. Check that channel's permissions for Bloo's role.`, null);
    }
  }

  // Feeds paused after failing, and roles Fluxer refused.
  for (const f of rowsBy.feeds ?? []) {
    if (!on(f.enabled) && f.auto_disabled_at) {
      add('warn', 'Feeds', `The feed "${f.display_name || f.name || 'unnamed'}" is paused`, 'It kept failing, so Bloo paused it. Check its link and channel, then turn it back on.', 'settings-feeds', `${prefix}webhook enable ${f.id}`);
    }
  }
  try {
    for (const l of db.prepare('SELECT role_id FROM role_locks WHERE guild_id = ?').all(guildId)) {
      const name = roles.get(String(l.role_id))?.name;
      add('error', 'Roles', `Fluxer refused to give out ${name ? `@${name}` : 'a role'}`, 'Bloo stopped handing it out until its role is moved above it, or it gets Manage Roles. It checks again every 10 minutes.', 'roles-manager');
    }
  } catch { /* no role locks table yet */ }

  // Not set up yet.
  const gs = rowsBy.general;
  if (!gs?.modlog_channel_id) add('info', 'Mod log', 'No mod log channel', 'Bans, kicks, warnings and timeouts aren\'t posted anywhere for staff to see.', 'modlog', `${prefix}modlog cases #mod-log`);
  const wc = rowsBy.welcome;
  if (!wc || !(on(wc.welcome_enabled) || wc.welcome_channel_id)) add('info', 'Welcome', 'New members aren\'t welcomed', 'A welcome message or card helps people find their way in.', 'settings-welcome', `${prefix}welcome channel #welcome`);
  if (!am || !on(am.enabled)) add('info', 'Automod', 'Automod is off', 'Spam, mass mentions, caps and invite links aren\'t caught automatically.', 'settings-automod', `${prefix}automod on`);
  if (!rowsBy.tickets?.channel_id) add('info', 'Tickets', 'No ticket panel', 'Members have no private way to reach staff.', 'tickets', `${prefix}ticket setup`);

  const order = { error: 0, warn: 1, info: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  const counts = { error: 0, warn: 0, info: 0 };
  for (const i of issues) counts[i.severity]++;
  return { issues, counts, checkedAt: Math.floor(Date.now() / 1000) };
}

export function clearHealthCache(guildId) {
  metaCache.delete(guildId);
}
