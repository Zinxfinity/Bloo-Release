// A member's display name for places that can't show a mention, like embed
// titles. Tries the cache first, then asks Fluxer for the member (server
// nickname, then display name, then username). The member cache is often
// empty, so going by the cache alone gave "Unknown" for most people.
export async function memberDisplayName(client, guildId, userId, fallback = 'Someone') {
  try {
    const cached = client?.guilds?.get?.(guildId)?.members?.cache?.get?.(userId);
    if (cached?.displayName) return cached.displayName;
  } catch { /* fall through to the API */ }
  try {
    const m = await client?.rest?.get(`/guilds/${guildId}/members/${userId}`);
    const name = m?.nick || m?.user?.global_name || m?.user?.username;
    if (name) return name;
  } catch { /* not a member, or Fluxer didn't answer */ }
  try {
    const u = await client?.rest?.get(`/users/${userId}`);
    const name = u?.global_name || u?.username;
    if (name) return name;
  } catch { /* best effort */ }
  return fallback;
}
