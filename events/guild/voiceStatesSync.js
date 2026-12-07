// ============================================================
//  events/guild/voiceStatesSync.js
//
//  When the bot connects, each server sends who is already in which
//  voice channel. handlers/activityLog.js remembers it, so the first
//  move or leave after a restart is logged correctly rather than as
//  a join.
// ============================================================

import { Events } from '@fluxerjs/core';
import { seedVoiceStates } from '../../handlers/activityLog.js';

export default {
  name: Events.VoiceStatesSync,
  once: false,

  execute(client, { guildId, voiceStates } = {}) {
    if (guildId) seedVoiceStates(guildId, voiceStates);
  },
};
