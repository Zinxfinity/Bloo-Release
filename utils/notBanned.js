// Did Fluxer say "this person isn't banned"?
//
// Fluxer doesn't answer an unban for someone who isn't banned with a 404:
// it's a 400 "Invalid form body" with USER_IS_NOT_BANNED on user_id. A ban
// lookup (GET /guilds/{id}/bans/{user}) for someone not banned is 404
// UNKNOWN_BAN. Code that treated only 404 as "already unbanned" reported
// a failed unban, or retried one forever.

const NOT_BANNED = /USER_IS_NOT_BANNED|UNKNOWN_BAN/i;

/** For an error thrown by client.rest (FluxerAPIError). */
export function isNotBannedError(err) {
  if (!err) return false;
  if (err.statusCode === 404 || err.status === 404) return true;
  return NOT_BANNED.test(`${JSON.stringify(err.errors ?? '')} ${err.code ?? ''} ${err.message ?? ''}`);
}

/** For a fetch() Response from the Fluxer API (dashboard routes). */
export async function isNotBannedResponse(res) {
  if (!res) return false;
  if (res.status === 404) return true;
  if (res.status !== 400) return false;
  const body = await res.clone().json().catch(() => null);
  return NOT_BANNED.test(JSON.stringify(body ?? ''));
}
