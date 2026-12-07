// Logging only (handlers/logging/server.js). Other work on this event lives
// in events/guild/ when there is any.
import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';

let handler = null;

export default {
  name: Events.InviteCreate,
  once: false,

  async execute(client, invite) {
    handler ??= (await import('../../handlers/logging/server.js')).logInviteCreate;
    try { await handler(client, invite); } catch (err) { logger.warn('[LOGS] InviteCreate log failed:', err?.message ?? err); }
  },
};
