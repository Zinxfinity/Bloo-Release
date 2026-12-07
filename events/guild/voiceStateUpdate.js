// ============================================================
//  events/guild/voiceStateUpdate.js
//
//  Voice channel joins, leaves and moves for the activity log
//  (b!modlog enable voice). The logic is handlers/activityLog.js
//  logVoiceState; this file only wires up the gateway event, which
//  fluxerjs passes through as the raw VOICE_STATE_UPDATE payload.
// ============================================================

import { Events } from '@fluxerjs/core';
import logger from '../../utils/logger.js';
import { logVoiceState } from '../../handlers/activityLog.js';

export default {
  name: Events.VoiceStateUpdate,
  once: false,

  async execute(client, data) {
    try {
      await logVoiceState(client, data);
    } catch (err) {
      logger.warn('[VOICE] voiceStateUpdate failed:', err.message);
    }
  },
};
