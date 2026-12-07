// Every error report across the whole bot goes through here, to one webhook
// (ERROR_WEBHOOK_URL), instead of the old per-subsystem channel IDs
// (ERROR_CHANNEL_QUARANTINE, _WEBHOOKS, _MODERATION, _XP, _ECONOMY, _GENERAL),
// most of which nothing ever actually posted to. A plain webhook URL also
// means this works from the dashboard process too, which has no gateway
// client to fetch a channel through.
import logger from '../utils/logger.js';
import { isNetworkError, describeNetworkError } from '../utils/fluxerGuard.js';

const WEBHOOK_URL = process.env.ERROR_WEBHOOK_URL;
const COLOR       = 0xef4444;
const RETRY_AFTER_MS = 60_000;
// When the webhook can't be reached, hold reports for a minute. Each attempt
// otherwise waits on a dead connection and logs its own failure, and a report
// can't get out that way anyway.
let unreachableUntil = 0;

/**
 * @param {string} category Human-readable label shown in the embed title,
 *   e.g. "Economy", "Moderation", "Dashboard", "Tickets". Not a routing key,
 *   everything goes to the same webhook now, this is purely so you can tell
 *   what broke at a glance.
 * @param {{ title?, guildId?, command?, userId?, extra?, error? }} payload
 */
export async function reportError(category, payload = {}) {
  if (!WEBHOOK_URL) return;
  if (Date.now() < unreachableUntil) return;

  const { title, guildId, command, userId, extra, error } = payload;
  // A lost connection is logged and the watchdog alerts on it. Reporting it
  // would mean sending it over the connection that just failed.
  if (isNetworkError(error)) return;

  let description = '';
  if (guildId)  description += `**Guild:** \`${guildId}\`\n`;
  if (command)  description += `**Command:** \`${command}\`\n`;
  if (userId)   description += `**User:** \`${userId}\`\n`;
  if (extra)    description += `**Extra:** ${extra}\n`;
  if (error) {
    const stack = (error.stack ?? String(error)).slice(0, 1000);
    description += `\`\`\`\n${stack}\n\`\`\``;
  }

  try {
    await fetch(WEBHOOK_URL, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Bloo Errors',
        embeds: [{
          title:       `🔴 ${category} — ${title ?? 'Error'}`,
          description: description || 'No details available.',
          color:       COLOR,
          timestamp:   new Date().toISOString(),
        }],
      }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (sendErr) {
    if (isNetworkError(sendErr)) {
      unreachableUntil = Date.now() + RETRY_AFTER_MS;
      logger.warn(`[REPORTER] Can't reach the error webhook, holding reports for ${RETRY_AFTER_MS / 1000}s: ${describeNetworkError(sendErr)}`);
    } else {
      logger.error('[REPORTER] Failed to send error report:', sendErr);
    }
  }
}
