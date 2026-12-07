// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.ThreadUpdate,
  once: false,

  async execute(client, oldThread, thread) {
    handler ??= (await import('../../handlers/logging/server.js')).logThreadUpdate;
    try { await handler(client, oldThread, thread); } catch (err) { logger.warn('[LOGS] ThreadUpdate log failed:', err?.message ?? err); }
  },
};
