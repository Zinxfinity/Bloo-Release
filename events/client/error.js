import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';
import { reportError } from '../../handlers/errorReporter.js';
import { isNetworkError, describeNetworkError } from '../../utils/fluxerGuard.js';

// The library retries a lost connection by itself and raises an error for each
// attempt, so an outage was hundreds of lines. One a minute says the same.
let connectionLoggedAt = 0;

export default {
  name: Events.Error,
  once: false,

  async execute(client, error) {
    if (isNetworkError(error)) {
      if (Date.now() - connectionLoggedAt < 60_000) return;
      connectionLoggedAt = Date.now();
      logger.warn(`[CLIENT ERROR] Connection problem, the library is retrying: ${describeNetworkError(error)}`);
      return;
    }
    logger.error('[CLIENT ERROR]', error);
    await reportError('Gateway', { title: 'Client error', error });
  },
};
