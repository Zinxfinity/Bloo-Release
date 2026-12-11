// ============================================================
//  utils/messageScope.js
//
//  Two things every message check needs to agree on.
//
//  channelScope: the channel a message is in, plus its parent when it's a
//  thread or forum post. Exempt channels, ignored channels and bot channels
//  are picked as channels, so a thread inside one counts as that channel.
//  Only threads use their parent: a normal channel's parent is its category.
//
//  checkedText: the text a filter should read. A forwarded message keeps its
//  text in messageSnapshots and arrives with empty content, so a forward used
//  to carry a blocked word or link straight past automod, the word filter and
//  link enforcement.
// ============================================================

export function channelScope(client, channelId) {
  if (!channelId) return [];
  const id = String(channelId);
  const ch = client?.channels?.get?.(id) ?? client?.channels?.cache?.get?.(id) ?? null;
  const parent = ch?.isThread?.() ? ch.parentId : null;
  return parent ? [id, String(parent)] : [id];
}

// True when the channel or (for a thread) its parent is in the list.
export function inChannelList(client, channelId, list) {
  if (!list?.length) return false;
  const ids = new Set(list.map(String));
  return channelScope(client, channelId).some(id => ids.has(id));
}

export function checkedText(message) {
  const parts = [message?.content ?? ''];
  for (const s of message?.messageSnapshots ?? []) if (s?.content) parts.push(s.content);
  return parts.filter(Boolean).join('\n');
}

// Messages Bloo's own filters removed in the last minute. The word filter's
// deleted-message scan skips them: automod or link enforcement removing a
// message isn't someone hiding a blocked word.
const blooDeleted = new Set();
export function markBlooDeleted(id) {
  if (!id) return;
  blooDeleted.add(String(id));
  setTimeout(() => blooDeleted.delete(String(id)), 60_000).unref?.();
}
export const wasBlooDeleted = id => blooDeleted.has(String(id));

// Deletes through the message when it can, else through REST: an uncached
// edit arrives as a PartialMessage, which has no delete().
export async function deleteMessage(client, message) {
  markBlooDeleted(message?.id);
  if (typeof message?.delete === 'function') return message.delete();
  return client.rest.delete(`/channels/${message.channelId}/messages/${message.id}`);
}

// Something worth checking or logging: text, a forward, or attachments.
export function hasBody(message) {
  return !!(message?.content
    || message?.messageSnapshots?.length
    || message?.attachments?.size || message?.attachments?.length
    || message?.stickers?.length);
}
