// ─── Ticket title sync ────────────────────────────────────────────────────────
// Keeps each open ticket's channel name and its record in step when a change
// was missed: a channel staff renamed before ticket titles existed, a rename
// made while Bloo was offline (channel updates aren't replayed), or a rename
// Bloo itself couldn't make (an outage or rate limit, marked rename_pending).
//
// Which side wins:
//   rename_pending  the record is right, so the channel is renamed to match
//   otherwise       the channel is right (staff renamed it), so the record
//                   takes its title or type from the name, the same as a live
//                   rename (handleTicketRename)
//
// Channel names come from the gateway's cache, so checking costs no requests;
// only actual fixes call Fluxer, one at a time with a gap between them.
// Runs a minute after start, then every 30 minutes, and on b!ticket sync.
import logger from '../../utils/logger.js';
import { stmts } from './schema.js';
import { expectedChannelName, renameTicketChannel, handleTicketRename } from './lifecycle.js';

const FIRST_RUN_MS = 60_000;
const EVERY_MS = 30 * 60_000;
const GAP_MS = 1_500;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// guildId: only that server (the command), or every server Bloo is in.
export async function syncTicketTitles(client, { guildId = null } = {}) {
  const out = { checked: 0, renamed: 0, fromChannel: 0, skipped: 0, failed: 0 };
  let tickets = stmts.listOpenWithChannel.all();
  if (guildId) tickets = tickets.filter(t => t.guild_id === guildId);
  for (const t of tickets) {
    const channel = client.channels?.get?.(t.channel_id);
    // Not in the cache: the server isn't loaded yet, or the channel is gone
    // (the ticket's own cleanup handles deleted channels).
    if (!channel?.name) { out.skipped++; continue; }
    out.checked++;
    const expected = expectedChannelName(t.guild_id, t);
    if (channel.name === expected) {
      if (t.rename_pending) stmts.setRenamePending.run(0, t.guild_id, t.case_id);
      continue;
    }
    try {
      if (t.rename_pending) {
        const res = await renameTicketChannel(client, t.guild_id, t);
        res.ok ? out.renamed++ : out.failed++;
      } else {
        const res = await handleTicketRename(client, t.guild_id, t.channel_id, channel.name);
        if (res?.ok && (res.changed || res.newCaseId)) out.fromChannel++;
        else continue; // nothing to change (e.g. a type renamed since it opened): no gap needed
      }
    } catch (err) {
      out.failed++;
      logger.warn(`[TICKET] Sync of ${t.case_id} failed:`, err.message);
    }
    await sleep(GAP_MS);
  }
  if (out.renamed || out.fromChannel || out.failed) {
    logger.info(`[TICKET] Title sync: ${out.checked} checked, ${out.renamed} channel(s) renamed, ${out.fromChannel} record(s) updated from channel names, ${out.failed} failed`);
  }
  return out;
}

export function startTicketTitleSync(client) {
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try { await syncTicketTitles(client); } catch (err) { logger.warn('[TICKET] Title sync failed:', err.message); }
    finally { busy = false; }
  };
  setTimeout(run, FIRST_RUN_MS).unref?.();
  setInterval(run, EVERY_MS).unref?.();
}
