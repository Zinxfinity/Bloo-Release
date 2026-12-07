// ─── Who did it: recent audit log entries ─────────────────────────────────────
// Fluxer sends an audit log entry over the gateway (GUILD_AUDIT_LOG_ENTRY_CREATE)
// for most changes a person makes: a channel edited, a role given, someone
// else's message deleted. Logs use them to say who did it and why, without
// asking Fluxer's API. Entries are kept in memory for a minute; the gateway
// event and the entry can arrive in either order, so a log waits a moment
// for its entry before posting.
//
// Bloo only receives these with the View Audit Log permission. Without it,
// logs still post, just without "by".

// Fluxer audit log action types (@fluxerjs/types AuditLogActionType).
export const AUDIT = {
  GuildUpdate: 1, ChannelCreate: 10, ChannelUpdate: 11, ChannelDelete: 12,
  OverwriteCreate: 13, OverwriteUpdate: 14, OverwriteDelete: 15,
  MemberKick: 20, MemberPrune: 21, MemberBanAdd: 22, MemberBanRemove: 23, MemberUpdate: 24,
  MemberRoleUpdate: 25, MemberMove: 26, MemberDisconnect: 27, BotAdd: 28,
  RoleCreate: 30, RoleUpdate: 31, RoleDelete: 32,
  InviteCreate: 40, InviteUpdate: 41, InviteDelete: 42,
  WebhookCreate: 50, WebhookUpdate: 51, WebhookDelete: 52,
  EmojiCreate: 60, EmojiUpdate: 61, EmojiDelete: 62,
  MessageDelete: 72, MessageBulkDelete: 73, MessagePin: 74, MessageUnpin: 75,
  StickerCreate: 90, StickerUpdate: 91, StickerDelete: 92,
};

const KEEP_MS = 60_000;
const recent = new Map(); // guildId -> [{ ...entry, at, used }]

export function rememberAudit(entry) {
  const guildId = entry?.guildId;
  if (!guildId) return;
  const now = Date.now();
  const list = (recent.get(guildId) ?? []).filter(e => now - e.at < KEEP_MS);
  list.push({ ...entry, at: now, used: false });
  recent.set(guildId, list.slice(-100));
  if (recent.size > 5000) recent.delete(recent.keys().next().value);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// The newest unused entry of one of `types` that `match` accepts, waiting up
// to `waitMs` for it to arrive. Marks it used, so two logs don't both claim
// one entry. Returns { userId, reason, changes, options } or null.
export async function findAudit(guildId, types, match = () => true, { waitMs = 1500 } = {}) {
  const want = new Set([].concat(types));
  const deadline = Date.now() + waitMs;
  for (;;) {
    const list = recent.get(guildId) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.used || !want.has(e.actionType) || Date.now() - e.at > KEEP_MS) continue;
      if (!match(e)) continue;
      e.used = true;
      return e;
    }
    if (Date.now() >= deadline) return null;
    await sleep(250);
  }
}

// A change's before and after, by key ("name", "topic"...).
export const changeOf = (entry, key) => entry?.changes?.find(c => c.key === key) ?? null;
