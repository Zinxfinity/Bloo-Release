// ─── Every kind of log Bloo can post ──────────────────────────────────────────
// One list for the command (b!modlog enable <word>), the dashboard's Logging
// page and the code that posts. Built 2026-11-24 from member requests: Aplyet
// (embeds, message links, who deleted) and gatomutualista (forum logging,
// more log types).
//
// key     the word used in b!modlog enable/disable and the setting's name
// group   where it goes: each group can have its own channel, and in a forum
//         each group gets its own post
// column  for the log kinds that existed before, the switch they already had
//         (table.column), so nobody's settings change. New kinds are stored
//         in log_kind_settings.
// audit   true when the entry only comes from Fluxer's audit log, so Bloo
//         needs the View Audit Log permission to see it at all. Other kinds
//         use it only to say who did something.

export const LOG_GROUPS = {
  messages: { label: 'Messages', post: 'Message logs', about: 'Message edits, deletions, pins and cleared reactions.' },
  members: { label: 'Members', post: 'Member logs', about: 'Joins, leaves, role changes, name and avatar changes.' },
  voice: { label: 'Voice', post: 'Voice logs', about: 'Voice channel joins, leaves and moves, and moderators moving or disconnecting people.' },
  structure: { label: 'Channels and roles', post: 'Channel and role logs', about: 'Channels, their permissions, and roles being created, changed or deleted.' },
  server: { label: 'Server', post: 'Server logs', about: 'Server settings, emoji and stickers, webhooks and bots added.' },
  community: { label: 'Invites and threads', post: 'Invite and thread logs', about: 'Invites made or deleted, and threads or forum posts made, changed or deleted.' },
};

export const LOG_KINDS = [
  { key: 'sent', group: 'messages', label: 'Messages sent', column: 'message_log_config.log_sent', about: 'Every message sent (busy servers: use with care).' },
  { key: 'edited', group: 'messages', label: 'Messages edited', column: 'message_log_config.log_edits', about: 'Before and after, with a link to the message.' },
  { key: 'deleted', group: 'messages', label: 'Messages deleted', column: 'message_log_config.log_deletes', about: 'The content, when it was sent and deleted, and who deleted it when a moderator did. A purge is one entry.' },
  { key: 'pins', group: 'messages', label: 'Pins', audit: true, about: 'Messages pinned or unpinned, and by whom.' },
  { key: 'reactions', group: 'messages', label: 'Reactions cleared', about: 'All reactions removed from a message at once.' },
  { key: 'joins', group: 'members', label: 'Joins', column: 'modlog_config.log_joins', about: 'Who joined and how old their account is.' },
  { key: 'leaves', group: 'members', label: 'Leaves', column: 'modlog_config.log_leaves', about: 'Who left and how long they had been in the server.' },
  { key: 'roles', group: 'members', label: 'Member role changes', column: 'modlog_config.log_role_changes', about: 'Roles given to or taken from a member, and by whom.' },
  { key: 'nicks', group: 'members', label: 'Name changes', column: 'modlog_config.log_nick_changes', about: 'Nickname and username changes.' },
  { key: 'avatars', group: 'members', label: 'Avatar changes', about: 'A member\'s server avatar changing.' },
  { key: 'voice', group: 'voice', label: 'Voice activity', column: 'modlog_config.log_voice', about: 'Joins, leaves and moves between voice channels.' },
  { key: 'voicemod', group: 'voice', label: 'Voice moderation', audit: true, about: 'A moderator moving someone to another channel or disconnecting them.' },
  { key: 'channels', group: 'structure', label: 'Channels', about: 'Channels and categories created, changed (name, topic, slowmode and more) or deleted.' },
  { key: 'permissions', group: 'structure', label: 'Channel permissions', about: 'Permission changes on a channel, for a role or a member.' },
  { key: 'serverroles', group: 'structure', label: 'Roles', about: 'Roles created, changed (name, colour, permissions) or deleted.' },
  { key: 'server', group: 'server', label: 'Server settings', about: 'Name, icon, banner, verification level and other server settings.' },
  { key: 'emoji', group: 'server', label: 'Emoji and stickers', audit: true, about: 'Emoji and stickers added, renamed or removed.' },
  { key: 'webhooks', group: 'server', label: 'Webhooks', audit: true, about: 'Webhooks created, changed or deleted.' },
  { key: 'bots', group: 'server', label: 'Bots added', audit: true, about: 'A bot being added to the server, and by whom.' },
  { key: 'invites', group: 'community', label: 'Invites', about: 'Invites made (by whom, for which channel, how long and how many uses) or deleted.' },
  { key: 'threads', group: 'community', label: 'Threads and posts', about: 'Threads and forum posts made, renamed, archived, locked or deleted.' },
];

export const KIND = Object.fromEntries(LOG_KINDS.map(k => [k.key, k]));
export const kindsIn = group => LOG_KINDS.filter(k => k.group === group);

// Old words people may type, mapped to today's keys.
export const KIND_ALIASES = {
  edits: 'edited', edit: 'edited', deletes: 'deleted', delete: 'deleted', join: 'joins', leave: 'leaves',
  nicknames: 'nicks', names: 'nicks', pin: 'pins', avatar: 'avatars', channel: 'channels', perms: 'permissions',
  emojis: 'emoji', stickers: 'emoji', webhook: 'webhooks', bot: 'bots', invite: 'invites', thread: 'threads',
  posts: 'threads', guild: 'server', settings: 'server',
};
export const resolveKind = word => {
  const w = String(word ?? '').toLowerCase();
  return KIND[w] ? w : KIND_ALIASES[w] ?? null;
};

// Colours for the embed style, by what happened.
export const LOG_COLORS = {
  create: 0x4ade80, // green: something added, someone joined
  update: 0x60a5fa, // blue: something changed
  delete: 0xf87171, // red: something removed, someone left
  neutral: 0x94a3b8, // grey
  move: 0xfbbf24,   // amber: moved, pinned
};
