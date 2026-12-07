// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.GuildUpdate,
  once: false,

  async execute(client, oldGuild, guild) {
    handler ??= (await import('../../handlers/logging/server.js')).logServerUpdate;
    try { await handler(client, oldGuild, guild); } catch (err) { logger.warn('[LOGS] GuildUpdate log failed:', err?.message ?? err); }
  },
};
