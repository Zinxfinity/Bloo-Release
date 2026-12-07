#!/usr/bin/env node
// ============================================================
//  scripts/cleanupStaleGuilds.mjs
//
//  Shows servers the bot has marked as left, and erases their data.
//  The bot does this on its own once a day (handlers/staleGuilds.js):
//  it marks servers missing from its gateway connection's server
//  list and erases them after a grace period. This script is for
//  looking at that list, or erasing sooner by hand.
//
//  It asks Fluxer nothing. The old version fetched
//  GET /users/@me/guilds, which returns at most one page of servers,
//  so past ~200 servers it either refused to run or would have
//  treated live servers as gone.
//
//  Usage:
//    node scripts/cleanupStaleGuilds.mjs              summary of marked servers (changes nothing)
//    node scripts/cleanupStaleGuilds.mjs --list       same, plus every marked server id
//    node scripts/cleanupStaleGuilds.mjs --execute    erase those past the grace period
//    node scripts/cleanupStaleGuilds.mjs --execute --now   erase every marked server
// ============================================================
import 'dotenv/config';
import '../config/envClean.js';
import { markedGuilds, markedReport, eraseGuild, guildScopedTables, GRACE_DAYS } from '../handlers/staleGuilds.js';

const EXECUTE = process.argv.includes('--execute');
const NOW     = process.argv.includes('--now');

const marked = markedGuilds();
if (!marked.length) {
  console.log('No servers are marked as left. (The bot marks them in its daily check.)');
  process.exit(0);
}

const report = markedReport();
console.log(`${marked.length} server(s) marked as left (grace period ${GRACE_DAYS} days).`);
console.log(`${report.recordedLeave} of them Bloo also has its own record of leaving (guild_leaves).`);
console.log('Tables holding their data, by number of those servers:');
for (const t of report.byTable.slice(0, 15)) console.log(`  ${t.table.padEnd(30)} ${t.servers}`);
if (process.argv.includes('--list')) for (const g of marked) console.log(`  ${g.guild_id}  missing for ${g.days.toFixed(1)} day(s)`);
else console.log('(Add --list to print every marked server id.)');

const due = marked.filter(g => NOW || g.days >= GRACE_DAYS);
if (!EXECUTE) {
  console.log(`\n${due.length} would be erased with --execute${NOW ? ' --now' : ''}. Nothing was changed.`);
  process.exit(0);
}

const tables = guildScopedTables();
let rows = 0;
for (const g of due) rows += eraseGuild(g.guild_id, tables);
console.log(`\nErased ${due.length} server(s), ${rows} row(s), across ${tables.length} table(s).`);
process.exit(0);
