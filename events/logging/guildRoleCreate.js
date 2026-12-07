// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.GuildRoleCreate,
  once: false,

  async execute(client, role) {
    handler ??= (await import('../../handlers/logging/server.js')).logRoleCreate;
    try { await handler(client, role); } catch (err) { logger.warn('[LOGS] GuildRoleCreate log failed:', err?.message ?? err); }
  },
};
