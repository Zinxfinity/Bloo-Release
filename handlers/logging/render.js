// ─── One log entry in the server's chosen style ───────────────────────────────
// Every log builds one entry and this draws it:
//   detailed  plain text: a heading, the person, the details, then the IDs
//             in small print (Fluxer's search finds all of it)
//   minimal   one line
//   embed     a card with fields and a colour by what happened, like Fluxy's
//             logs (Aplyet's request, 2026-11-24)
//
// entry: {
//   icon, title, color: 'create'|'update'|'delete'|'move'|'neutral' or a number,
//   channelId     where it happened (shown as Channel),
//   user          { id, tag, nick } the person it's about,
//   userLabel     'Author' for messages, 'Member' otherwise,
//   description   one short line under the title (embed) or after the user (text),
//   fields        [{ name, value, inline }],
//   body          { name, value } long text (a message's content), quoted,
//   before, after the old and new text of an edit,
//   by            { id, tag } who did it, reason: why (from the audit log),
//   link          a message link, shown as "Open message",
//   ids           [['User ID', '123'], ['Message ID', '456']] for the small print,
//   time          unix seconds (default now),
//   minimal       the one-line summary for the minimal style,
// }
import { LOG_COLORS } from './kinds.js';

const FIELD_MAX = 1024;
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 40).trimEnd()}… (${t.length - (n - 40)} more characters)` : t; };
const quote = s => String(s).split('\n').map(l => `> ${l}`).join('\n');
const person = u => (u?.id ? `<@${u.id}> ${u.tag ?? ''}`.trim() : (u?.tag ?? 'Unknown'));
const colorOf = c => (typeof c === 'number' ? c : LOG_COLORS[c] ?? LOG_COLORS.neutral);

function textEntry(e, now) {
  const where = e.channelId ? ` in <#${e.channelId}>` : '';
  const lines = [`${e.icon} **${e.title}**${where}, <t:${e.time ?? now}:F>`];
  if (e.user) lines.push(`**${e.userLabel ?? 'User'}:** ${person(e.user)}${e.user.nick ? `, nickname **${e.user.nick}**` : ''}`);
  if (e.description) lines.push(e.description);
  for (const f of e.fields ?? []) lines.push(`**${f.name}:** ${f.value}`);
  if (e.before != null) lines.push('**Before:**', quote(clip(e.before, 900)), '**After:**', quote(clip(e.after, 900)));
  if (e.body) lines.push(`**${e.body.name}:**`, quote(clip(e.body.value, 1700)));
  if (e.by) lines.push(`**By:** ${person(e.by)}${e.reason ? `, reason: ${e.reason}` : ''}`);
  if (e.link) lines.push(`**Message:** [Open message](${e.link})`);
  if (e.ids?.length) lines.push(`-# ${e.ids.map(([k, v]) => `${k}: ${v}`).join(' · ')}`);
  return lines.join('\n').slice(0, 2000);
}

function minimalEntry(e) {
  const where = e.channelId && !String(e.minimal ?? '').includes(`<#${e.channelId}>`) ? ` in <#${e.channelId}>` : '';
  const who = e.user ? `${e.user.tag ?? person(e.user)} ` : '';
  const by = e.by ? ` (by ${e.by.tag ?? person(e.by)})` : '';
  return `${e.icon} ${who}${e.minimal ?? e.title}${where}${by}`.replace(/\s+/g, ' ').slice(0, 2000);
}

function embedEntry(e, now) {
  const fields = [];
  if (e.user) fields.push({ name: e.userLabel ?? 'Member', value: clip(`${person(e.user)}${e.user.nick ? `\nNickname: ${e.user.nick}` : ''}`, FIELD_MAX), inline: true });
  if (e.channelId) fields.push({ name: 'Channel', value: `<#${e.channelId}>`, inline: true });
  for (const f of e.fields ?? []) fields.push({ name: f.name, value: clip(f.value || '​', FIELD_MAX), inline: !!f.inline });
  if (e.before != null) {
    fields.push({ name: 'Before', value: clip(e.before || '​', FIELD_MAX), inline: false });
    fields.push({ name: 'After', value: clip(e.after || '​', FIELD_MAX), inline: false });
  }
  if (e.by) fields.push({ name: 'By', value: clip(`${person(e.by)}${e.reason ? `\nReason: ${e.reason}` : ''}`, FIELD_MAX), inline: true });
  if (e.link) fields.push({ name: 'Message Link', value: `[Open message](${e.link})`, inline: false });
  const desc = [e.description, e.body ? `**${e.body.name}**\n${clip(e.body.value, 3800)}` : null].filter(Boolean).join('\n\n');
  return {
    title: clip(e.title, 256),
    color: colorOf(e.color),
    ...(desc ? { description: desc } : {}),
    fields: fields.slice(0, 25),
    ...(e.ids?.length ? { footer: { text: clip(e.ids.map(([k, v]) => `${k}: ${v}`).join(' • '), 2048) } } : {}),
    timestamp: new Date((e.time ?? now) * 1000).toISOString(),
  };
}

// The message body to post.
export function renderEntry(style, e) {
  const now = Math.floor(Date.now() / 1000);
  if (style === 'embed') return { embeds: [embedEntry(e, now)] };
  return { content: style === 'minimal' ? minimalEntry(e) : textEntry(e, now) };
}
