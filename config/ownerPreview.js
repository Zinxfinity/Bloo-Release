// "View as Server Owner" on the dashboard, enforced on the server.
//
// A bot owner can switch the dashboard into a preview where they have only
// what the server itself gives them: Fluxer ownership, their Fluxer roles and
// any dashboard grant. Being a bot owner or an economy admin counts for
// nothing. Until 2026-12-05 the preview only hid things in the browser, so
// every request still ran with full bot-owner access.
//
// dashboard/server.js runs each request of a previewing session inside
// runAsServerOwner(). Every bot-owner and economy-admin check (dashAccess.js,
// economyAdmins.js, maintenanceMode.js, commandPermissions.js) asks
// previewingAs() first and answers no for that person. Nothing outside such a
// request is affected: the bot process never calls runAsServerOwner, and a
// check about someone else (a ban target, say) is answered normally.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

/** The BOT_OWNERS list itself, ignoring any preview. Only for deciding who may preview. */
export function isRealBotOwner(userId) {
  return (process.env.BOT_OWNERS ?? '').split(',').map(s => s.trim()).filter(Boolean).includes(String(userId));
}

/** Run fn (and everything it awaits) as a preview for userId. */
export function runAsServerOwner(userId, fn) {
  return store.run({ userId: String(userId) }, fn);
}

/** True while handling a previewing request from this user. */
export function previewingAs(userId) {
  const s = store.getStore();
  return !!s && userId != null && s.userId === String(userId);
}
