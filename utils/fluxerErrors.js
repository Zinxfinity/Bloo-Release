// Turning Fluxer's errors into something a person can act on.
//
// Fluxer answers a request it won't accept with 400 INVALID_FORM_BODY and
// an `errors` list of { path, code, message }, for example
// { path: 'embeds.0.title', code: 'STRING_LENGTH_INVALID', message: ... }
// (docs.fluxer.com/http-api/errors/). The top-level message is always just
// "Invalid form body", which is what commands used to show.
//
// Every other failure is sorted into a kind, so callers can decide what to
// do without matching on message text:
//
//   input         Fluxer refused what was sent (400, or a known code)
//   permission    Bloo lacks a permission, or its role is too low (403)
//   missing       the channel, role, member or message is gone (404)
//   rate_limited  Fluxer, or Bloo's own request guard, asked for a pause
//   unavailable   Fluxer is down, slow or unreachable (5xx, network)
//   auth          Fluxer refused Bloo's own token (401)
//   unknown       anything else, which is likely a bug in Bloo
//
// Only `unknown` and `auth` are Bloo's fault. The rest are facts about the
// server or Fluxer, and must never quarantine a command (handlers/
// commandHandler.js) or read like a crash on the dashboard.
//
// Errors from @fluxerjs/rest carry the request's method and path, and the
// dashboard builds the same shape with apiErrorFromResponse(), so the
// message can name the action that failed ("kick that member") and what
// Bloo needs for it ("Kick Members, and a role above theirs").

import { randomBytes } from 'crypto';

// What a field path means, for the fields Bloo sends.
const FIELD_NAMES = [
  [/^content$/, 'the message text'],
  [/^embeds\.\d+\.title$/, 'the embed title'],
  [/^embeds\.\d+\.description$/, 'the embed description'],
  [/^embeds\.\d+\.fields\.\d+\.name$/, 'an embed field name'],
  [/^embeds\.\d+\.fields\.\d+\.value$/, 'an embed field value'],
  [/^embeds\.\d+\.fields$/, 'the embed fields'],
  [/^embeds\.\d+\.footer\.text$/, 'the embed footer'],
  [/^embeds\.\d+\.author\.name$/, 'the embed author'],
  [/^embeds\.\d+\.(url|image\.url|thumbnail\.url|author\.(url|icon_url)|footer\.icon_url)$/, 'an embed link'],
  [/^embeds\.\d+\.color$/, 'the embed colour'],
  [/^embeds(\.\d+)?$/, 'the embed'],
  [/^nick$/, 'the nickname'],
  [/^name$/, 'the name'],
  [/^topic$/, 'the channel topic'],
  [/^rate_limit_per_user$/, 'the slowmode'],
  [/^communication_disabled_until$/, 'the timeout length'],
  [/^messages$/, 'the messages to delete'],
  [/^color$/, 'the colour'],
  [/^applied_tags$/, 'the forum tags'],
  [/^(user_id|recipient_id)$/, 'the user'],
  [/^role_id$/, 'the role'],
];

// Codes worth saying in plain words; anything else uses Fluxer's own message.
// Whatever the status, these are facts about the request, not Bloo failing.
const CODE_TEXT = {
  USER_IS_NOT_BANNED: 'that person isn\'t banned in this server',
  TIMEOUT_CANNOT_EXCEED_365_DAYS: 'a timeout can\'t be longer than 365 days',
  INVALID_TIMEOUT_VALUE: 'that timeout length isn\'t valid',
  CANNOT_SEND_MESSAGES_TO_USER: 'that person can\'t receive messages from Bloo',
  COMMUNITY_MEMBER_DMS_DISABLED: 'that person has DMs from server members turned off',
  DIRECT_MESSAGES_DISABLED: 'that person has DMs turned off',
  CANNOT_DM_YOURSELF: 'Bloo can\'t DM itself',
  INVALID_ROLE_ID: 'that role can\'t be used here (it may be @everyone)',
  CONTENT_EXCEEDS_MAX_LENGTH: 'the message is too long',
  EMBEDS_EXCEED_MAX_CHARACTERS: 'the embed has too much text in total',
  TOO_MANY_EMBEDS: 'there are too many embeds',
  MESSAGE_IDS_CANNOT_BE_EMPTY: 'there were no messages to delete',
  CANNOT_DELETE_MORE_THAN_100_MESSAGES: 'at most 100 messages can be deleted at once',
  NOT_A_VALID_UNICODE_EMOJI: 'that isn\'t an emoji Fluxer recognises',
  URL_MUST_USE_HTTPS: 'links must start with https://',
  INVALID_URL_FORMAT: 'that link isn\'t a valid web address',
  WEBHOOK_NAME_LENGTH_INVALID: 'the webhook name must be 1 to 80 characters',
  CANNOT_REPLY_TO_SYSTEM_MESSAGE: 'Bloo can\'t reply to a system message',
  FORUM_TAG_REQUIRED: 'that forum needs a tag on every post',
  UNKNOWN_FORUM_TAG: 'one of the forum tags no longer exists',
  CANNOT_SEND_EMPTY_MESSAGE: 'the message was empty',
  CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL: 'that channel doesn\'t take messages, so pick a text channel',
  CANNOT_EXECUTE_ON_DM: 'that doesn\'t work in DMs',
  CANNOT_EDIT_OTHER_USER_MESSAGE: 'Bloo can only edit its own messages',
  CANNOT_MODIFY_SYSTEM_WEBHOOK: 'that webhook belongs to Fluxer and can\'t be changed',
  EXPLICIT_CONTENT_CANNOT_BE_SENT: 'Fluxer blocked it as explicit content',
  NSFW_CONTENT_AGE_RESTRICTED: 'Fluxer blocked it as age-restricted content',
  USER_BANNED_FROM_GUILD: 'that person is banned from this server',
  SLOWMODE_RATE_LIMITED: 'the channel\'s slowmode hasn\'t finished yet',
  MESSAGE_TOTAL_ATTACHMENT_SIZE_TOO_LARGE: 'the attachments are too large',
  USER_NOT_IN_VOICE: 'that person isn\'t in a voice channel',
  VOICE_CHANNEL_FULL: 'that voice channel is full',
  INVALID_CHANNEL_TYPE: 'that kind of channel can\'t be used for this',
  MAX_GUILD_ROLES: 'the server has as many roles as Fluxer allows',
  MAX_GUILD_CHANNELS: 'the server has as many channels as Fluxer allows',
  MAX_CATEGORY_CHANNELS: 'that category has as many channels as Fluxer allows',
  MAX_PINS_PER_CHANNEL: 'that channel has as many pins as Fluxer allows',
  MAX_REACTIONS: 'that message has as many reactions as Fluxer allows',
  MAX_WEBHOOKS_PER_CHANNEL: 'that channel has as many webhooks as Fluxer allows',
  MAX_WEBHOOKS_PER_GUILD: 'the server has as many webhooks as Fluxer allows',
  MAX_WEBHOOKS: 'the server has as many webhooks as Fluxer allows',
  MAX_EMOJIS: 'the server has as many emojis as Fluxer allows',
  MAX_ANIMATED_EMOJIS: 'the server has as many animated emojis as Fluxer allows',
  MAX_STICKERS: 'the server has as many stickers as Fluxer allows',
  MAX_INVITES: 'the server has as many invites as Fluxer allows',
};

// 404s and UNKNOWN_* codes: what's gone.
const MISSING_TEXT = {
  UNKNOWN_CHANNEL: 'that channel doesn\'t exist anymore, or Bloo can\'t see it',
  UNKNOWN_ROLE: 'that role doesn\'t exist anymore',
  UNKNOWN_MEMBER: 'that person isn\'t in this server',
  UNKNOWN_USER: 'there\'s no Fluxer account with that ID',
  UNKNOWN_MESSAGE: 'that message doesn\'t exist anymore',
  UNKNOWN_EMOJI: 'that emoji doesn\'t exist anymore, or Bloo can\'t use it',
  UNKNOWN_WEBHOOK: 'that webhook was deleted',
  UNKNOWN_GUILD: 'Bloo isn\'t in that server anymore',
  UNKNOWN_BAN: 'that person isn\'t banned in this server',
  UNKNOWN_INVITE: 'that invite doesn\'t exist anymore',
  UNKNOWN_STICKER: 'that sticker doesn\'t exist anymore',
};

const HIERARCHY = 'its highest role has to be above theirs (nobody can do this to the server owner)';
const ROLE_BELOW = 'the role has to be below Bloo\'s highest role';

// What a request was trying to do, from its method and path (IDs replaced
// by :id), and what Bloo needs for it. First match wins, so specific paths
// come before general ones.
const ACTIONS = [
  ['PUT', /^\/guilds\/:id\/members\/:id\/roles\/:id$/, 'give that role', `Bloo needs Manage Roles, and ${ROLE_BELOW}.`],
  ['DELETE', /^\/guilds\/:id\/members\/:id\/roles\/:id$/, 'remove that role', `Bloo needs Manage Roles, and ${ROLE_BELOW}.`],
  ['PATCH', /^\/guilds\/:id\/members\/@me$/, 'change its own profile in this server', 'Bloo needs Change Nickname.'],
  ['DELETE', /^\/guilds\/:id\/members\/:id$/, 'kick that member', `Bloo needs Kick Members, and ${HIERARCHY}.`],
  ['PATCH', /^\/guilds\/:id\/members\/:id$/, 'change that member', `Bloo needs Timeout Members for a timeout or Manage Nicknames for a nickname, and ${HIERARCHY}.`],
  ['GET', /^\/guilds\/:id\/members/, 'read the member list', null],
  ['PUT', /^\/guilds\/:id\/bans\/:id$/, 'ban that person', `Bloo needs Ban Members, and ${HIERARCHY}.`],
  ['DELETE', /^\/guilds\/:id\/bans\/:id$/, 'unban that person', 'Bloo needs Ban Members.'],
  ['GET', /^\/guilds\/:id\/bans/, 'look up bans', 'Bloo needs Ban Members.'],
  ['POST', /^\/guilds\/:id\/roles$/, 'create a role', 'Bloo needs Manage Roles.'],
  ['PATCH', /^\/guilds\/:id\/roles$/, 'move that role', `Bloo needs Manage Roles, and ${ROLE_BELOW}.`],
  ['PATCH', /^\/guilds\/:id\/roles\/:id$/, 'edit that role', `Bloo needs Manage Roles, and ${ROLE_BELOW}.`],
  ['DELETE', /^\/guilds\/:id\/roles\/:id$/, 'delete that role', `Bloo needs Manage Roles, and ${ROLE_BELOW}.`],
  ['GET', /^\/guilds\/:id\/roles$/, 'read the server\'s roles', null],
  ['POST', /^\/guilds\/:id\/channels$/, 'create a channel', 'Bloo needs Manage Channels.'],
  ['GET', /^\/guilds\/:id\/channels$/, 'read the server\'s channels', null],
  ['GET', /^\/guilds\/:id\/audit-logs/, 'read the audit log', 'Bloo needs View Audit Log.'],
  ['POST', /^\/channels\/:id\/messages\/bulk[-_]delete$/, 'delete those messages', 'Bloo needs Manage Messages in that channel.'],
  ['POST', /^\/channels\/:id\/messages\/:id\/crosspost$/, 'publish that announcement', 'Bloo needs Send Messages and Manage Messages in that channel.'],
  ['PUT', /^\/channels\/:id\/messages\/:id\/reactions\//, 'react to that message', 'Bloo needs Add Reactions and Read Message History in that channel.'],
  ['DELETE', /^\/channels\/:id\/messages\/:id\/reactions/, 'remove those reactions', 'Bloo needs Manage Messages in that channel.'],
  ['POST', /^\/channels\/:id\/messages$/, 'post in that channel', 'Bloo needs View Channel and Send Messages there, plus Embed Links for embeds and Attach Files for images.'],
  ['PATCH', /^\/channels\/:id\/messages\/:id$/, 'edit that message', 'Bloo needs View Channel there, and can only edit its own messages.'],
  ['DELETE', /^\/channels\/:id\/messages\/:id$/, 'delete that message', 'Bloo needs Manage Messages in that channel to delete other people\'s messages.'],
  ['GET', /^\/channels\/:id\/messages/, 'read the messages in that channel', 'Bloo needs View Channel and Read Message History there.'],
  ['*', /\/pins(\/|$)/, 'pin that message', 'Bloo needs Manage Messages in that channel.'],
  ['*', /^\/channels\/:id\/permissions\/:id$/, 'change that channel\'s permissions', 'Bloo needs Manage Roles (or Manage Channels) in that channel.'],
  ['*', /^\/channels\/:id\/webhooks$/, 'set up a webhook in that channel', 'Bloo needs Manage Webhooks there.'],
  ['POST', /^\/channels\/:id\/threads/, 'start a post in that channel', 'Bloo needs View Channel and Send Messages there.'],
  ['PATCH', /^\/channels\/:id$/, 'change that channel', 'Bloo needs Manage Channels there.'],
  ['DELETE', /^\/channels\/:id$/, 'delete that channel', 'Bloo needs Manage Channels there.'],
  ['GET', /^\/channels\/:id$/, 'see that channel', 'Bloo needs View Channel there.'],
  ['POST', /^\/users\/@me\/channels$/, 'open a DM with that person', null],
];

const PERM_CODES = new Set(['MISSING_PERMISSIONS', 'MISSING_ACCESS', 'ACCESS_DENIED', 'MISSING_ACL']);
const DOWN_CODES = new Set(['SERVICE_UNAVAILABLE', 'GATEWAY_TIMEOUT', 'RESOURCE_LOCKED', 'PROCESSING_FAILED', 'UPDATE_FAILED', 'CHANNEL_INDEXING']);
const NET_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);
const AUTH_CODES = new Set(['UNAUTHORIZED', 'INVALID_TOKEN', 'INVALID_AUTH_TOKEN']);

/** The validation entries in a Fluxer error, as [{ path, code, message }]. */
export function formErrors(err) {
  const raw = err?.errors;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(e => ({ path: e?.path ?? '', code: e?.code ?? '', message: e?.message ?? '' }));
  // Discord-style nesting ({ field: { _errors: [{ code, message }] } }), in case.
  const out = [];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    for (const e of node._errors ?? []) out.push({ path, code: e?.code ?? '', message: e?.message ?? '' });
    for (const [k, v] of Object.entries(node)) if (k !== '_errors') walk(v, path ? `${path}.${k}` : k);
  };
  walk(raw, '');
  return out;
}

const statusOf = err => Number(err?.statusCode ?? err?.status) || null;

/** A 400 "Invalid form body" (Fluxer refused what was sent, not a failure). */
export function isFormError(err) {
  return statusOf(err) === 400 && (err?.code === 'INVALID_FORM_BODY' || formErrors(err).length > 0 || /invalid form body/i.test(err?.message ?? ''));
}

const fieldName = path => FIELD_NAMES.find(([re]) => re.test(path))?.[1] ?? (path && path !== 'root' ? `\`${path}\`` : null);

function formReason(err) {
  const parts = formErrors(err).slice(0, 3).map(({ path, code, message }) => {
    if (CODE_TEXT[code]) return CODE_TEXT[code];
    const field = fieldName(path);
    const raw = (message || code.replace(/_/g, ' ').toLowerCase()).replace(/\.$/, '');
    const why = raw.charAt(0).toLowerCase() + raw.slice(1);
    return field ? `${field}: ${why}` : why;
  });
  return parts.length ? `Fluxer didn't accept that: ${parts.join('; ')}` : 'Fluxer didn\'t accept that request (invalid form body)';
}

/** The request path with IDs as :id and no API prefix or query string. */
export function routeOf(path) {
  if (!path) return null;
  let p = String(path);
  try { if (/^https?:/i.test(p)) p = new URL(p).pathname; } catch { /* keep as is */ }
  return p.split('?')[0]
    .replace(/^\/api(?=\/)/, '')
    .replace(/^\/v\d+(?=\/)/, '')
    .replace(/\/\d{15,22}(?=\/|$)/g, '/:id');
}

/** { action, needs } for the request an error came from, or null. */
export function actionOf(err) {
  const route = routeOf(err?.path ?? err?.route);
  if (!route) return null;
  const method = String(err?.method ?? 'GET').toUpperCase();
  const hit = ACTIONS.find(([m, re]) => (m === '*' || m === method) && re.test(route));
  return hit ? { action: hit[2], needs: hit[3] } : null;
}

function networkCode(err) {
  for (let e = err, i = 0; e && i < 4; e = e.cause, i++) {
    if (typeof e.code === 'string' && NET_CODES.has(e.code)) return e.code;
    if (e.name === 'AbortError' || e.name === 'TimeoutError') return e.name;
  }
  return /fetch failed|socket hang up|network/i.test(err?.message ?? '') ? 'network' : null;
}

const fmtWait = s => !Number.isFinite(s) || s <= 0 ? 'a minute'
  : s < 60 ? `${Math.ceil(s)} seconds`
  : `${Math.ceil(s / 60)} minute${Math.ceil(s / 60) === 1 ? '' : 's'}`;
const sentence = s => s.replace(/\s+$/, '').replace(/[.!?]?$/, '.');

/**
 * Sort a failed request into a kind, with words for it.
 *
 *   kind     see the list at the top of this file
 *   reason   what went wrong, without the action ("Bloo doesn't have
 *            permission for that"), for callers that say the action first
 *   hint     what would fix it, or null
 *   message  one full sentence with the action, ready to show as is
 */
export function describeFluxerError(err) {
  if (!err) return { kind: 'unknown', status: null, code: null, reason: 'Unknown error', hint: null, message: 'Unknown error.' };
  const status = statusOf(err);
  const code = typeof err.code === 'string' ? err.code : null;
  const act = actionOf(err);
  const couldnt = act ? `Bloo couldn't ${act.action}` : 'That didn\'t work';
  const out = (kind, reason, hint = null) => ({
    kind, status, code, reason, hint,
    message: sentence(`${couldnt}: ${reason}`) + (hint ? ` ${sentence(hint)}` : ''),
  });

  if (isFormError(err)) {
    const reason = formReason(err);
    return { kind: 'input', status, code, reason, hint: null, message: sentence(reason) };
  }
  if (code && CODE_TEXT[code]) return out('input', CODE_TEXT[code]);
  if (code === 'BLOO_PAUSED' || err.name === 'FluxerPausedError' || status === 429 || code === 'RATE_LIMITED') {
    const secs = Number(err.retryAfter ?? err.retry_after);
    return out('rate_limited', `Fluxer is limiting how fast Bloo can send requests right now`, `Try again in ${fmtWait(secs)}.`);
  }
  if (status === 401 || (code && AUTH_CODES.has(code))) {
    return out('auth', 'Fluxer didn\'t accept Bloo\'s own login for that request', 'This is on Bloo\'s side and has been logged.');
  }
  if (status === 403 || (code && PERM_CODES.has(code))) {
    const hidden = code === 'MISSING_ACCESS';
    const reason = hidden ? 'Bloo can\'t see that channel' : 'Bloo doesn\'t have permission for that';
    const hint = act?.needs ?? 'Check Bloo\'s role permissions, and that its role is high enough in the role list.';
    const d = out('permission', reason, hint);
    if (act) d.message = `${hidden ? `Bloo can't see that channel, so it couldn't ${act.action}` : `Bloo doesn't have permission to ${act.action}`}. ${sentence(hint)}`;
    return d;
  }
  if (status === 404 || code?.startsWith('UNKNOWN_')) {
    return out('missing', MISSING_TEXT[code] ?? 'what it was acting on doesn\'t exist anymore');
  }
  const net = networkCode(err);
  if ((status && status >= 500) || (code && DOWN_CODES.has(code)) || net) {
    const what = status && status >= 500 ? `Fluxer had a problem answering (error ${status})` : net ? 'Bloo couldn\'t reach Fluxer' : 'Fluxer is busy with that right now';
    return out('unavailable', what, 'This is usually brief. Try again in a minute.');
  }
  if (status === 400) return out('input', String(err.message ?? 'Fluxer refused the request').replace(/\.$/, ''));
  const msg = err.message ?? String(err);
  return { kind: 'unknown', status, code, reason: msg, hint: null, message: msg };
}

/**
 * A readable reason for a Fluxer error, for messages that name the action
 * first ("Kick failed: <this>"). Ends with a full stop. Errors that aren't
 * from Fluxer come back as their own message, as before.
 */
export function explainFluxerError(err) {
  const d = describeFluxerError(err);
  if (d.kind === 'unknown') return d.reason;
  return sentence(d.reason) + (d.hint ? ` ${sentence(d.hint)}` : '');
}

/** True for failures that are about the server or Fluxer, not a bug in Bloo. */
export function isExpectedFluxerError(err) {
  const kind = describeFluxerError(err).kind;
  return kind !== 'unknown' && kind !== 'auth';
}

/**
 * The error @fluxerjs/rest would throw, built from a fetch() Response that
 * wasn't ok, so dashboard routes and the bot describe failures the same way.
 * Reads the body, so call it at most once per response.
 */
export async function apiErrorFromResponse(res, { method = 'GET', path = null } = {}) {
  let body = null;
  try { body = await res.clone().json(); } catch { /* not JSON */ }
  const err = new Error(body?.message || `Fluxer answered ${res.status}`);
  err.name = 'FluxerAPIError';
  err.status = err.statusCode = res.status;
  err.code = body?.code ?? null;
  err.errors = body?.errors;
  err.method = String(method).toUpperCase();
  err.path = path ?? (() => { try { return new URL(res.url).pathname; } catch { return null; } })();
  if (body?.retry_after != null) err.retryAfter = body.retry_after;
  else if (res.headers?.get?.('retry-after')) err.retryAfter = Number(res.headers.get('retry-after'));
  return err;
}

/**
 * A short reference for an unexpected error, shown to the person and put in
 * the log line, so a report like "it says ER-7K2QX9" leads to the full error.
 */
export function errorRef() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return 'ER-' + [...randomBytes(6)].map(b => A[b % A.length]).join('');
}
