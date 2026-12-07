// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.ChannelUpdate,
  once: false,

  async execute(client, oldChannel, channel) {
    handler ??= (await import('../../handlers/logging/server.js')).logChannelUpdate;
    try { await handler(client, oldChannel, channel); } catch (err) { logger.warn('[LOGS] ChannelUpdate log failed:', err?.message ?? err); }
  },
};
