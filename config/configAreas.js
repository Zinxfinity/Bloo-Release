// ============================================================
//  config/configAreas.js
//
//  Every per-server settings area, described once. Change history and undo
//  (handlers/configHistory.js), the health check (handlers/guildHealth.js),
//  settings export and import (handlers/configTransfer.js) and the "same in
//  chat" hint after a dashboard save all read this list, so they agree on
//  what an area is.
//
//  Fields:
//    id, label    stable id (stored in history rows) and the name shown
//    page         dashboard data-page that edits it, for links
//    tier         dashboard tier needed to undo a change (the same tier the
//                 page's save route asks for)
//    table        SQLite table; every one has a guild_id column
//    shape        'row'  = one row per server, keyed by guild_id
//                 'list' = many rows per server, keyed by pk (guild_id is
//                 always added to the WHERE clause as well)
//    pk           list areas: the columns that identify a row
//    refs         columns holding Fluxer IDs: { col, kind, list?, when? }
//                 kind 'channel' | 'category' | 'role'; list = a JSON array
//                 or comma-separated string of IDs; when(row) limits the
//                 reference to rows it applies to
//    assigns      role columns Bloo hands out, so the health check wants them
//                 below Bloo's own highest role
//    skip         columns never diffed, undone or exported (timestamps,
//                 counters, who-did-it, posted message IDs)
//    noExport     extra columns left out of exports only (user IDs, uploads)
//    undo         true: every change can be undone
//                 'changes': edited rows can be undone, added or removed
//                 rows can't (re-adding them would skip work the save did,
//                 such as reacting to a message or clearing seen feed items)
//                 false: history only
//    exportable   included in settings export and import
//    hints        col -> (value, row, ctx) => command text, or null. Only
//                 commands checked against their command files. ctx.p is
//                 the server's prefix, ctx.ch(id) / ctx.role(id) give the
//                 chat mention for an ID.
//    listHints    list areas: { added, removed, changed } (row, ctx) => text
//
//  Live data (cases, warnings, tickets, giveaways, polls, scheduled posts,
//  analytics rows) isn't config and isn't here.
// ============================================================

const onOff = v => (Number(v) ? 'on' : 'off');

export const AREAS = [
  {
    id: 'general', label: 'General settings', page: 'settings-general', tier: 'admin',
    table: 'guild_settings', shape: 'row',
    refs: [{ col: 'modlog_channel_id', kind: 'channel' }],
    skip: ['updated_at'],
    undo: true, exportable: true,
    hints: {
      prefix: v => v ? `{p}prefix ${v}` : '{p}prefix reset',
      command_cooldown_s: v => `{p}cooldown ${v}`,
      spam_lockout: v => `{p}cooldown lockout ${onOff(v)}`,
      spam_staff_exempt: v => `{p}cooldown staff ${Number(v) ? 'exempt' : 'include'}`,
      modlog_channel_id: (v, r, c) => v ? `{p}modlog channel ${c.ch(v)}` : null,
    },
  },
  {
    id: 'automod', label: 'Automod', page: 'settings-automod', tier: 'admin',
    table: 'automod_config', shape: 'row',
    refs: [
      { col: 'log_channel_id', kind: 'channel' },
      { col: 'exempt_channels', kind: 'channel', list: true },
      { col: 'exempt_roles', kind: 'role', list: true },
    ],
    skip: ['updated_at'],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}automod ${onOff(v)}`,
      spam_threshold: (v, r) => `{p}automod spam ${r.spam_threshold} ${r.spam_window_s}`,
      spam_window_s: (v, r) => `{p}automod spam ${r.spam_threshold} ${r.spam_window_s}`,
      caps_threshold: (v, r) => `{p}automod caps ${r.caps_threshold} ${r.caps_min_length}`,
      caps_min_length: (v, r) => `{p}automod caps ${r.caps_threshold} ${r.caps_min_length}`,
      mention_threshold: v => `{p}automod mentions ${v}`,
      emoji_threshold: v => `{p}automod emoji ${v}`,
      invite_action: v => `{p}automod invites ${v}`,
      spam_action: v => `{p}automod action spam ${v}`,
      caps_action: v => `{p}automod action caps ${v}`,
      mention_action: v => `{p}automod action mentions ${v}`,
      emoji_action: v => `{p}automod action emoji ${v}`,
    },
  },
  {
    id: 'wordfilter', label: 'Word filter', page: 'settings-wordfilter', tier: 'admin',
    table: 'word_blacklist_config', shape: 'row',
    refs: [
      { col: 'log_channel_id', kind: 'channel' },
      { col: 'exempt_channels', kind: 'channel', list: true },
      { col: 'exempt_roles', kind: 'role', list: true },
    ],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}wordfilter set enabled ${onOff(v)}`,
      scan_messages: v => `{p}wordfilter set scan-messages ${onOff(v)}`,
      scan_edited: v => `{p}wordfilter set scan-edited ${onOff(v)}`,
      scan_deleted: v => `{p}wordfilter set scan-deleted ${onOff(v)}`,
      scan_names: v => `{p}wordfilter set scan-names ${onOff(v)}`,
      silent: v => `{p}wordfilter set silent ${onOff(v)}`,
      action: v => `{p}wordfilter set action ${v}`,
      log_channel_id: (v, r, c) => v ? `{p}wordfilter set log ${c.ch(v)}` : null,
    },
  },
  {
    id: 'safeword', label: 'Safeword', page: 'safeword', tier: 'admin',
    table: 'safeword_config', shape: 'row',
    refs: [
      { col: 'alert_channel_id', kind: 'channel' },
      { col: 'lock_channels', kind: 'channel', list: true },
      { col: 'ping_role_id', kind: 'role' },
      { col: 'trigger_roles', kind: 'role', list: true },
      { col: 'bypass_roles', kind: 'role', list: true },
    ],
    skip: ['updated_at'],
    // Bypass members are user IDs, which mean nothing in another server.
    noExport: ['bypass_users'],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}safeword ${onOff(v)}`,
      act_raidmode: v => `{p}safeword raidmode ${onOff(v)}`,
      delete_trigger: v => `{p}safeword delete ${onOff(v)}`,
      user_daily: v => `{p}safeword limit user ${v}`,
      channel_daily: v => `{p}safeword limit channel ${v}`,
      alert_channel_id: (v, r, c) => (v ? `{p}safeword alert ${c.ch(v)}` : '{p}safeword alert here'),
      ping_role_id: (v, r, c) => (v && Number(r?.act_ping) ? `{p}safeword ping ${c.role(v)}` : null),
    },
  },
  {
    id: 'links', label: 'Link enforcement', page: 'settings-links', tier: 'admin',
    table: 'link_enforcement_config', shape: 'row',
    refs: [
      { col: 'alert_channel_id', kind: 'channel' },
      { col: 'approval_channel_id', kind: 'channel' },
      { col: 'alert_role_id', kind: 'role' },
    ],
    undo: true, exportable: true,
  },
  {
    id: 'link-scanner', label: 'Link scanner', page: 'settings-links', tier: 'admin',
    table: 'link_scanner_config', shape: 'row',
    refs: [{ col: 'channel_whitelist', kind: 'channel', list: true }],
    undo: true, exportable: true,
  },
  {
    id: 'antiraid', label: 'Anti-raid and verification', page: 'settings-antiraid', tier: 'admin',
    table: 'antiraid_config', shape: 'row',
    refs: [
      { col: 'alert_channel', kind: 'channel' },
      { col: 'verify_channel_id', kind: 'channel' },
      { col: 'log_channel_id', kind: 'channel' },
      { col: 'verified_role_id', kind: 'role' },
      { col: 'role_id', kind: 'role' },
    ],
    assigns: ['verified_role_id'],
    skip: ['activated_by', 'activated_at', 'verify_panel_msg_id', 'guild_name'],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}antiraid ${onOff(v)}`,
      verified_role_id: (v, r, c) => v ? `{p}antiraid role ${c.role(v)}` : null,
    },
  },
  {
    id: 'welcome', label: 'Welcome and goodbye', page: 'settings-welcome', tier: 'admin',
    table: 'welcome_config', shape: 'row',
    refs: [
      { col: 'welcome_channel_id', kind: 'channel' },
      { col: 'goodbye_channel_id', kind: 'channel' },
      { col: 'autorole_id', kind: 'role' },
      { col: 'welcome_after_role', kind: 'role' },
    ],
    assigns: ['autorole_id'],
    skip: ['updated_at', 'card_upload_by', 'card_upload_at', 'card_upload_guild_name'],
    noExport: ['card_background'],
    undo: true, exportable: true,
    hints: {
      welcome_channel_id: (v, r, c) => `{p}welcome channel ${v ? c.ch(v) : 'off'}`,
      welcome_message: v => `{p}welcome message ${v || 'off'}`,
      goodbye_channel_id: (v, r, c) => `{p}welcome goodbye channel ${v ? c.ch(v) : 'off'}`,
      goodbye_message: v => v ? `{p}welcome goodbye message ${v}` : null,
      autorole_id: (v, r, c) => `{p}welcome autorole ${v ? c.role(v) : 'off'}`,
      welcome_after_role: (v, r, c) => v ? `{p}welcome afterrole ${c.role(v)}` : null,
      welcome_card: v => `{p}welcome card ${onOff(v)}`,
      card_theme: v => v ? `{p}welcome card theme ${v}` : null,
      card_title: v => `{p}welcome card title ${v || 'off'}`,
      card_subtitle: v => `{p}welcome card subtitle ${v || 'off'}`,
      dm_enabled: v => `{p}welcome dm ${onOff(v)}`,
      dm_message: v => v ? `{p}welcome dm ${v}` : null,
    },
  },
  {
    id: 'xp', label: 'XP settings', page: 'xpmanager', tier: 'admin',
    table: 'xp_config', shape: 'row',
    refs: [{ col: 'levelup_channel', kind: 'channel' }],
    skip: ['updated_at'],
    undo: true, exportable: true,
    // b!xp config <key> <value>, keys from XP_SETTINGS in commands/general/xp.js
    hints: Object.fromEntries([
      ['enabled', 'enabled', true], ['xp_min', 'min'], ['xp_max', 'max'], ['xp_cooldown_s', 'cooldown'],
      ['levels_enabled', 'levels', true], ['levelup_notify', 'notify', true], ['levelup_message', 'message'],
      ['levelup_color', 'color'], ['levelup_image', 'image'], ['role_rewards', 'rolerewards', true],
      ['stack_roles', 'stackroles', true], ['decay_enabled', 'decay', true], ['decay_rate_pct', 'decayrate'],
      ['decay_interval_days', 'decaydays'], ['decay_floor_mode', 'decayfloormode'], ['decay_floor_xp', 'decayfloor'],
      ['role_remove_on_decay', 'decayroles', true],
    ].map(([col, key, toggle]) => [col, v => `{p}xp config ${key} ${toggle ? onOff(v) : (v ?? 'none')}`])
      .concat([['levelup_channel', (v, r, c) => `{p}xp config channel ${v ? c.ch(v) : 'none'}`]])),
  },
  {
    id: 'xp-channels', label: 'XP channel multipliers', page: 'xpmanager', tier: 'admin',
    table: 'xp_channel_rules', shape: 'list', pk: ['channel_id'],
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
    listHints: {
      added: (r, c) => `{p}xp multiplier ${c.ch(r.channel_id)} ${r.multiplier}`,
      changed: (r, c) => `{p}xp multiplier ${c.ch(r.channel_id)} ${r.multiplier}`,
      removed: (r, c) => `{p}xp multiplier ${c.ch(r.channel_id)} reset`,
    },
  },
  {
    id: 'xp-roles', label: 'XP role multipliers', page: 'xpmanager', tier: 'admin',
    table: 'xp_role_rules', shape: 'list', pk: ['role_id'],
    refs: [{ col: 'role_id', kind: 'role' }],
    undo: true, exportable: true,
    listHints: {
      added: (r, c) => `{p}xp multiplier ${c.role(r.role_id)} ${r.multiplier}`,
      changed: (r, c) => `{p}xp multiplier ${c.role(r.role_id)} ${r.multiplier}`,
      removed: (r, c) => `{p}xp multiplier ${c.role(r.role_id)} reset`,
    },
  },
  {
    id: 'xp-rewards', label: 'XP reward roles', page: 'xpmanager', tier: 'admin',
    table: 'xp_role_rewards', shape: 'list', pk: ['level'],
    refs: [{ col: 'role_id', kind: 'role' }],
    assigns: ['role_id'],
    undo: true, exportable: true,
    listHints: { added: (r, c) => `{p}xp rolereward add ${r.level} ${c.role(r.role_id)}` },
  },
  {
    id: 'xp-level-roles', label: 'XP level roles', page: 'xpmanager', tier: 'admin',
    table: 'xp_level_roles', shape: 'list', pk: ['level', 'role_id'],
    refs: [{ col: 'role_id', kind: 'role' }],
    assigns: ['role_id'],
    undo: true, exportable: true,
  },
  {
    id: 'starboard', label: 'Starboard', page: 'starboard', tier: 'admin',
    table: 'starboard_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}starboard ${onOff(v)}`,
      channel_id: (v, r, c) => `{p}starboard channel ${v ? c.ch(v) : 'off'}`,
      threshold: v => `{p}starboard threshold ${v}`,
      emoji: v => v ? `{p}starboard emoji ${v}` : null,
      self_star: v => `{p}starboard selfstar ${onOff(v)}`,
      ignore_bots: v => `{p}starboard bots ${Number(v) ? 'off' : 'on'}`,
    },
  },
  {
    id: 'starboard-categories', label: 'Starboard categories', page: 'starboard', tier: 'admin',
    table: 'starboard_category_overrides', shape: 'list', pk: ['category_id'],
    refs: [{ col: 'category_id', kind: 'category' }, { col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
  },
  {
    id: 'tickets', label: 'Tickets', page: 'tickets', tier: 'admin',
    table: 'ticket_config', shape: 'row',
    refs: [
      { col: 'channel_id', kind: 'channel' },
      { col: 'category_id', kind: 'category' },
      { col: 'support_role_id', kind: 'role' },
    ],
    skip: ['panel_message_id', 'ticket_counter'],
    undo: true, exportable: true,
  },
  {
    id: 'ticket-options', label: 'Ticket options', page: 'tickets', tier: 'admin',
    table: 'ticket_options', shape: 'list', pk: ['id'],
    refs: [{ col: 'support_role_id', kind: 'role' }, { col: 'category_id', kind: 'category' }],
    undo: true, exportable: true,
  },
  {
    // Close tags (2026-11-24, handlers/ticketSystem/closeTags.js). Only the
    // server's own tags and changes to the ready-made ones are stored here.
    id: 'ticket-close-tags', label: 'Ticket close tags', page: 'tickets', tier: 'admin',
    table: 'ticket_close_tags', shape: 'list', pk: ['tag'],
    undo: true, exportable: true,
    listHints: {
      added: r => (r.hidden ? `{p}ticket closetag remove ${r.tag}` : `{p}ticket closetag add ${r.tag} ${r.label}`),
      changed: r => (r.hidden ? `{p}ticket closetag remove ${r.tag}` : `{p}ticket closetag add ${r.tag} ${r.label}`),
    },
  },
  {
    id: 'warnings', label: 'Warning settings', page: 'settings-warnings', tier: 'admin',
    table: 'warn_config', shape: 'row',
    refs: [
      { col: 'warn_channel_id', kind: 'channel' },
      { col: 'warnlog_channel_id', kind: 'channel' },
      { col: 'mute_role_id', kind: 'role' },
    ],
    assigns: ['mute_role_id'],
    undo: true, exportable: true,
  },
  {
    id: 'warn-thresholds', label: 'Warning punishments', page: 'settings-warnings', tier: 'admin',
    table: 'warn_thresholds', shape: 'list', pk: ['count'],
    undo: true, exportable: true,
  },
  {
    id: 'bans', label: 'Ban settings', page: 'settings-bans', tier: 'admin',
    table: 'ban_config', shape: 'row',
    refs: [{ col: 'approval_channel', kind: 'channel' }, { col: 'log_channel', kind: 'channel' }],
    skip: ['updated_at'],
    undo: true, exportable: true,
  },
  {
    id: 'appeals', label: 'Ban appeals', page: 'appeals', tier: 'admin',
    table: 'appeal_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
    hints: {
      channel_id: (v, r, c) => v ? `{p}appeal channel ${c.ch(v)}` : null,
      enabled: v => `{p}appeal ${Number(v) ? 'enable' : 'disable'}`,
      cooldown_days: v => `{p}appeal cooldown ${v}`,
    },
  },
  {
    id: 'confessions', label: 'Confessions', page: 'confessions', tier: 'admin',
    table: 'confession_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }, { col: 'mod_channel_id', kind: 'channel' }],
    noExport: ['blacklist', 'forum_tag_id'],
    undo: true, exportable: true,
  },
  {
    id: 'digest', label: 'Daily digest', page: 'digest', tier: 'admin',
    table: 'digest_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    skip: ['last_posted'],
    undo: true, exportable: true,
  },
  {
    id: 'recap', label: 'Weekly recap', page: 'digest', tier: 'admin',
    table: 'recap_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    skip: ['last_posted'],
    undo: true, exportable: true,
    hints: {
      enabled: v => `{p}recap ${onOff(v)}`,
      channel_id: (v, r, c) => v ? `{p}recap channel ${c.ch(v)}` : null,
      weekday: v => `{p}recap day ${['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][v] ?? v}`,
      hour_utc: v => `{p}recap hour ${v}`,
      names: v => `{p}recap names ${onOff(v)}`,
    },
  },
  {
    id: 'msglog', label: 'Message log', page: 'settings-msglog', tier: 'admin',
    table: 'message_log_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    skip: ['updated_at'],
    undo: true, exportable: true,
  },
  {
    id: 'msglog-ignored', label: 'Message log ignored channels', page: 'settings-msglog', tier: 'admin',
    table: 'message_log_ignored', shape: 'list', pk: ['channel_id'],
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
  },
  {
    // The log kinds added 2026-11-24 (handlers/logging/kinds.js). The older
    // kinds keep their columns in message_log_config and modlog_config.
    id: 'log-kinds', label: 'Log types', page: 'settings-msglog', tier: 'admin',
    table: 'log_kind_settings', shape: 'list', pk: ['kind'],
    undo: true, exportable: true,
    listHints: {
      added: r => `{p}modlog ${r.enabled ? 'enable' : 'disable'} ${r.kind}`,
      changed: r => `{p}modlog ${r.enabled ? 'enable' : 'disable'} ${r.kind}`,
    },
  },
  {
    id: 'log-group-channels', label: 'Log group channels', page: 'settings-msglog', tier: 'admin',
    table: 'log_group_channels', shape: 'list', pk: ['grp'],
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
    listHints: {
      added: (r, c) => `{p}modlog logchannel ${r.grp} ${c.ch(r.channel_id)}`,
      changed: (r, c) => `{p}modlog logchannel ${r.grp} ${c.ch(r.channel_id)}`,
      removed: r => `{p}modlog logchannel ${r.grp} off`,
    },
  },
  {
    id: 'activity-log', label: 'Activity log', page: 'settings-msglog', tier: 'admin',
    table: 'activity_log_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
  },
  {
    id: 'modlog', label: 'Mod log', page: 'modlog', tier: 'admin',
    table: 'modlog_config', shape: 'row',
    undo: true, exportable: true,
  },
  {
    id: 'modlog-rules', label: 'Mod log case layouts', page: 'modlog', tier: 'admin',
    table: 'modlog_action_rules', shape: 'list', pk: ['action'],
    refs: [{ col: 'channel_id', kind: 'channel' }, { col: 'ping_role_id', kind: 'role' }],
    undo: true, exportable: true,
  },
  {
    id: 'feeds', label: 'Feeds', page: 'settings-feeds', tier: 'admin',
    table: 'webhook_feeds', shape: 'list', pk: ['id'],
    refs: [{ col: 'channel_id', kind: 'channel' }, { col: 'ping_role_id', kind: 'role' }],
    skip: ['added_by', 'added_at', 'last_checked', 'fail_count', 'first_fail_at', 'auto_disabled_at'],
    noExport: ['applied_tags'],
    undo: 'changes', exportable: true,
  },
  {
    id: 'feed-alert', label: 'Feed alerts', page: 'settings-feeds', tier: 'admin',
    table: 'webhook_alert_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }, { col: 'role_id', kind: 'role' }],
    undo: true, exportable: true,
  },
  {
    id: 'role-persist', label: 'Role persistence', page: 'rolepersist', tier: 'mod',
    table: 'role_persist_config', shape: 'row',
    refs: [{ col: 'excluded_roles', kind: 'role', list: true }],
    undo: true, exportable: true,
  },
  {
    id: 'reaction-roles', label: 'Reaction roles', page: 'reactionroles', tier: 'admin',
    table: 'reaction_roles', shape: 'list', pk: ['message_id', 'emoji'],
    refs: [{ col: 'role_id', kind: 'role' }],
    assigns: ['role_id'],
    undo: 'changes', exportable: false, // tied to messages in this server
  },
  {
    id: 'role-menus', label: 'Role menus', page: 'rolemenu', tier: 'admin',
    table: 'role_menus', shape: 'list', pk: ['id'],
    refs: [{ col: 'channel_id', kind: 'channel' }, { col: 'post_channel_id', kind: 'channel' }],
    skip: ['message_id', 'created_at'],
    undo: false, exportable: false,
  },
  {
    id: 'role-menu-roles', label: 'Role menu roles', page: 'rolemenu', tier: 'admin',
    table: 'role_menu_entries', shape: 'list', pk: ['id'],
    refs: [{ col: 'role_id', kind: 'role' }],
    assigns: ['role_id'],
    undo: false, exportable: false,
  },
  {
    id: 'mute-role', label: 'Mute role', page: 'settings-warnings', tier: 'admin',
    table: 'mute_role_config', shape: 'row',
    refs: [{ col: 'role_id', kind: 'role' }],
    assigns: ['role_id'],
    skip: ['created_at'],
    undo: true, exportable: true,
  },
  {
    id: 'watchlist', label: 'Watchlist', page: 'settings-watchlist', tier: 'admin',
    table: 'watchlist_config', shape: 'row',
    refs: [{ col: 'channel_id', kind: 'channel' }],
    undo: true, exportable: true,
  },
  {
    id: 'bot-channels', label: 'Bot channels', page: 'settings-general', tier: 'admin',
    table: 'bot_channels', shape: 'list', pk: ['channel_id'],
    refs: [{ col: 'channel_id', kind: 'channel' }],
    skip: ['added_by', 'added_at'],
    undo: true, exportable: true,
  },
  {
    id: 'quote-cards', label: 'Quote cards', page: 'quote-cards', tier: 'admin',
    table: 'quote_card_config', shape: 'row',
    skip: ['updated_at'],
    undo: true, exportable: true,
  },
  {
    id: 'sticky-messages', label: 'Sticky messages', page: 'sticky-messages', tier: 'mod',
    table: 'sticky_messages', shape: 'list', pk: ['channel_id'],
    refs: [{ col: 'channel_id', kind: 'channel' }],
    skip: ['message_id', 'created_by', 'created_at', 'updated_at'],
    // Not exported: a sticky can point at a saved embed by its number,
    // which means nothing in another server.
    undo: 'changes', exportable: false,
  },
  {
    id: 'custom-commands', label: 'Custom commands', page: 'customcmds', tier: 'admin',
    table: 'custom_commands', shape: 'list', pk: ['trigger'],
    skip: ['created_by', 'created_at', 'uses'],
    undo: true, exportable: true,
  },
  {
    id: 'aliases', label: 'Command aliases', page: 'aliases', tier: 'co_owner',
    table: 'guild_command_aliases', shape: 'list', pk: ['alias'],
    skip: ['set_by', 'set_at'],
    undo: true, exportable: true,
  },
  {
    id: 'cmd-permissions', label: 'Command permissions', page: 'cmd-permissions', tier: 'co_owner',
    table: 'command_permissions', shape: 'list', pk: ['command_name'],
    refs: [{ col: 'required_value', kind: 'role', when: r => r.required_type === 'role' }],
    skip: ['set_by', 'set_at'],
    undo: true, exportable: true,
  },
  {
    id: 'dash-roles', label: 'Dashboard access roles', page: 'dashperms', tier: 'co_owner',
    table: 'dash_role_access', shape: 'list', pk: ['role_id'],
    refs: [{ col: 'role_id', kind: 'role' }],
    skip: ['granted_by', 'granted_at'],
    undo: true, exportable: false, // who can run a server is that server's own choice
  },
  // Punishment system (handlers/punishments.js). Edits can be undone; added
  // or removed counters, steps and links can't (a counter's steps and links
  // hang off its id). Not exported yet: a ladder's actions hold role and
  // channel IDs inside JSON, which import can't remap.
  {
    id: 'punish-counters', label: 'Punishment counters', page: 'punishments', tier: 'admin',
    table: 'punish_counters', shape: 'list', pk: ['name'],
    refs: [
      { col: 'log_channel_id', kind: 'channel' },
      { col: 'exempt_roles', kind: 'role', list: true },
      { col: 'exempt_channels', kind: 'channel', list: true },
    ],
    skip: ['id', 'created_by', 'created_at'],
    undo: 'changes', exportable: false,
    listHints: {
      added: r => `{p}punish add ${r.name}`,
      removed: r => `{p}punish remove ${r.name}`,
    },
  },
  {
    id: 'punish-steps', label: 'Punishment ladders', page: 'punishments', tier: 'admin',
    table: 'punish_steps', shape: 'list', pk: ['counter_id', 'points'],
    skip: ['id'],
    undo: 'changes', exportable: false,
  },
  {
    id: 'punish-sources', label: 'Punishment sources', page: 'punishments', tier: 'admin',
    table: 'punish_sources', shape: 'list', pk: ['source', 'counter_id'],
    undo: 'changes', exportable: false,
  },
];

export const AREA_BY_ID = new Map(AREAS.map(a => [a.id, a]));
export const areaById = id => AREA_BY_ID.get(id) ?? null;
