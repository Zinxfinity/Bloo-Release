// How old a Fluxer account is, in days, from its ID (a snowflake holds its
// creation time). Shared by giveaways and the economy; it lives here, not
// in handlers/economy/, because the release build has no economy folder.
const EPOCH_MS = 1420070400000;

export function accountAgeDays(userId) {
  try { return (Date.now() - (Number(BigInt(userId) >> 22n) + EPOCH_MS)) / 86400000; }
  catch { return Infinity; } // not a snowflake: don't lock anyone out on bad input
}
