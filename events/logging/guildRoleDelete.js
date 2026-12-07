// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.GuildRoleDelete,
  once: false,

  async execute(client, role, guildId, roleId) {
    handler ??= (await import('../../handlers/logging/server.js')).logRoleDelete;
    try { await handler(client, role, guildId, roleId); } catch (err) { logger.warn('[LOGS] GuildRoleDelete log failed:', err?.message ?? err); }
  },
};
