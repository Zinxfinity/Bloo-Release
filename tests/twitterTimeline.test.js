import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchTwitterTimeline } from '../handlers/twitterTimeline.js';

const originalEnv = process.env;
const originalFetch = globalThis.fetch;
afterEach(() => {
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

test('reads the nested timeline without polling the next page or reposting a pin', async () => {
  process.env = { BLIPBIRD_API_KEY: ' new ', TWITTERAPI_KEY: 'old' };
  let requests = 0;
  globalThis.fetch = async (url, options) => {
    requests++;
    assert.equal(url, 'https://api.blipbird.com/twitter/user/last_tweets?userName=a%26b');
    assert.equal(options.headers['X-API-Key'], 'new');
    assert.equal(options.redirect, 'error');
    return Response.json({
      data: { pin_tweet: { id: '1' }, tweets: [{ id: '2' }] },
      has_next_page: true, next_cursor: 'next',
    });
  };
  assert.deepEqual(await fetchTwitterTimeline('a&b'), [{ id: '2' }]);
  assert.equal(requests, 1);
});

test('legacy credentials stay on the original host, including on 410', async () => {
  process.env = { BLIPBIRD_API_KEY: ' ', TWITTERAPI_KEY: 'old' };
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).host, 'api.twitterapi.io');
    assert.equal(options.headers['X-API-Key'], 'old');
    return Response.json({ tweets: [] });
  };
  assert.deepEqual(await fetchTwitterTimeline('a'), []);
  globalThis.fetch = async () => new Response(null, { status: 410 });
  await assert.rejects(fetchTwitterTimeline('a'), /410/);
});

test('missing credentials and invalid responses are poll failures, not empty feeds', async () => {
  process.env = {};
  globalThis.fetch = async () => assert.fail('unexpected request');
  await assert.rejects(fetchTwitterTimeline('a'), /key/);
  process.env.BLIPBIRD_API_KEY = 'new';
  globalThis.fetch = async () => Response.json({ status: 'error', tweets: [] });
  await assert.rejects(fetchTwitterTimeline('a'), /Invalid/);
});
