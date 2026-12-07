// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.ThreadDelete,
  once: false,

  async execute(client, thread) {
    handler ??= (await import('../../handlers/logging/server.js')).logThreadDelete;
    try { await handler(client, thread); } catch (err) { logger.warn('[LOGS] ThreadDelete log failed:', err?.message ?? err); }
  },
};
