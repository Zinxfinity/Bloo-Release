// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.ChannelDelete,
  once: false,

  async execute(client, channel) {
    handler ??= (await import('../../handlers/logging/server.js')).logChannelDelete;
    try { await handler(client, channel); } catch (err) { logger.warn('[LOGS] ChannelDelete log failed:', err?.message ?? err); }
  },
};
