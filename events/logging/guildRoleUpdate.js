// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.GuildRoleUpdate,
  once: false,

  async execute(client, oldRole, role) {
    handler ??= (await import('../../handlers/logging/server.js')).logRoleUpdate;
    try { await handler(client, oldRole, role); } catch (err) { logger.warn('[LOGS] GuildRoleUpdate log failed:', err?.message ?? err); }
  },
};
