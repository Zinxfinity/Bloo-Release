// A webhook poll reads just the latest page. The poller owns the seen-ID history.
export async function fetchTwitterTimeline(handle) {
  const blipbirdKey = process.env.BLIPBIRD_API_KEY?.trim();
  const apiKey = blipbirdKey || process.env.TWITTERAPI_KEY?.trim();
  if (!apiKey) throw new Error('No X feed API key set in .env');

  const host = blipbirdKey ? 'api.blipbird.com' : 'api.twitterapi.io';
  const res = await fetch(
    `https://${host}/twitter/user/last_tweets?userName=${encodeURIComponent(handle)}`,
    { headers: { 'X-API-Key': apiKey }, redirect: 'error', signal: AbortSignal.timeout(10_000) }
  );
  if (!res.ok) throw new Error(`X feed HTTP ${res.status}`);

  const data = await res.json();
  const tweets = data?.data?.tweets ?? data?.tweets;
  if (data?.status === 'error' || !Array.isArray(tweets)) throw new Error('Invalid X timeline response');
  return tweets;
}
