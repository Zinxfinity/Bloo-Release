// ============================================================
//  config/punishSources.js
//
//  Every feature that can report an offence to the punishment engine
//  (handlers/punishments.js). A server points each source at one or more
//  of its counters, with a weight. A source with no counter keeps its own
//  old action, so nothing changes for a server until it sets one up.
//
//  wired: false would mean the feature doesn't report to the engine yet,
//  so it can't be assigned. Every source below reports now.
//  manual: a moderator's command. It counts only when the server links it
//  to a counter, escalating or quiet; the moderator's own action always
//  happens (see handlers/punishments.js).
// ============================================================

export const PUNISH_SOURCES = [
  { id: 'automod:mention', label: 'Automod: mention spam', wired: true },
  { id: 'automod:spam', label: 'Automod: message spam', wired: true },
  { id: 'automod:emoji', label: 'Automod: emoji spam', wired: true },
  { id: 'automod:caps', label: 'Automod: caps spam', wired: true },
  { id: 'automod:invite', label: 'Automod: invite links', wired: true },
  { id: 'wordfilter', label: 'Word filter', wired: true },
  { id: 'links', label: 'Link enforcement', wired: true },
  { id: 'safeword', label: 'Safeword overuse', wired: true },
  { id: 'raidmode', label: 'Raid Mode', wired: true },
  // Every warning, wherever it comes from: b!warn, the dashboard, automod
  // or word filter warns, safeword overuse, a counter's own warn step.
  // A live counter linked here replaces the warning thresholds.
  { id: 'warnings', label: 'Every warning (replaces warn thresholds)', wired: true },
  { id: 'manual:warn', label: 'b!warn', manual: true, wired: true },
  { id: 'manual:mute', label: 'b!mute and b!timeout', manual: true, wired: true },
  { id: 'manual:kick', label: 'b!kick', manual: true, wired: true },
];

export const sourceById = id => PUNISH_SOURCES.find(s => s.id === String(id ?? '').toLowerCase()) ?? null;
