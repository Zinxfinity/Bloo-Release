// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.MessageReactionRemoveAll,
  once: false,

  async execute(client, payload) {
    handler ??= (await import('../../handlers/logging/server.js')).logReactionsCleared;
    try { await handler(client, payload); } catch (err) { logger.warn('[LOGS] MessageReactionRemoveAll log failed:', err?.message ?? err); }
  },
};
