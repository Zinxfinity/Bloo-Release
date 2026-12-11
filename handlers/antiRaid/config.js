// ─── Anti-raid config CRUD ──────────────────────────────────────────────────────

import { stmts } from './schema.js';

export function getAntiRaidConfig(guildId) {
  stmts.ensureConfig.run(guildId);
  return stmts.getConfig.get(guildId);
}

// `mode` is the old name for verify_mode. Older antiraid_config tables only
// have verify_mode (the panel and captcha read that), so writing a `mode`
// column failed there and did nothing useful where it existed.
const ALIASES = { mode: 'verify_mode' };
const ALLOWED = ['enabled', 'verify_mode', 'verified_role_id', 'log_channel_id'];

export function setAntiRaidField(guildId, field, value) {
  const column = ALIASES[field] ?? field;
  if (!ALLOWED.includes(column)) throw new Error(`Unknown antiraid field: ${field}`);
  if (column === 'verify_mode' && !['dm', 'web'].includes(value)) {
    throw new Error(`verify_mode must be 'dm' or 'web', got ${value}`);
  }
  stmts.ensureConfig.run(guildId);
  stmts.setField(column).run(value, guildId);
}
