// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.InviteDelete,
  once: false,

  async execute(client, payload) {
    handler ??= (await import('../../handlers/logging/server.js')).logInviteDelete;
    try { await handler(client, payload); } catch (err) { logger.warn('[LOGS] InviteDelete log failed:', err?.message ?? err); }
  },
};
