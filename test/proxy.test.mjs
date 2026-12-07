import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { APPS } from '../src/apps.js';
import { claudeCost, claudeProblem, proxyRoute, spentToday, streamUsage, uploadedToday } from '../src/proxy.js';
import { FakeR2, fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const env = (extra = {}) => ({
  ALLOWED_ORIGINS: ORIGIN,
  ANTHROPIC_API_KEY: 'sk-test',
  ELEVENLABS_API_KEY: 'xi-test',
  GEMINI_API_KEY: 'g-test',
  VOICE_CACHE: new FakeR2(),
  ...extra,
});
const send = (path, { method = 'POST', body, origin = ORIGIN, headers = {} } = {}) => new Request(`https://w.example${path}`, {
  method,
  headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}), ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const ask = (extra = {}) => ({ model: 'claude-haiku-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'Hej' }], ...extra });

const sse = events => events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const STREAM = sse([
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 1 } } },
  { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Ciao' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } },
  { type: 'message_stop' },
]);

/** Fake Anthropic, ElevenLabs and Google. Returns the call log. */
function upstreams({ claude = () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Hej' }], usage: { input_tokens: 1_000_000, output_tokens: 1_000_000 } }), ttsStatus = 200, imageStatus = 200 } = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (u.includes('api.anthropic.com/v1/messages')) return claude();
    if (u.includes('api.elevenlabs.io/v1/voices')) return Response.json({ voices: [{ voice_id: 'v1', name: 'Sia' }] });
    if (u.includes('api.elevenlabs.io/v1/text-to-speech/')) {
      if (ttsStatus !== 200) return Response.json({ detail: { status: 'quota_exceeded', message: 'no credits' } }, { status: ttsStatus });
      return new Response(new TextEncoder().encode(`MP3:${JSON.parse(init.body).text}`), { headers: { 'Content-Type': 'audio/mpeg' } });
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      if (imageStatus !== 200) return Response.json({ error: { message: 'quota' } }, { status: imageStatus });
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] } }] });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  calls.restore = () => { globalThis.fetch = real; };
  return calls;
}

test('routes: only the four services, with an app name', () => {
  assert.deepEqual(proxyRoute('/claude/svengelska/v1/messages'), { service: 'claude', app: 'svengelska', rest: '/v1/messages' });
  assert.equal(proxyRoute('/live'), null);
  assert.equal(proxyRoute('/claude/svengelska'), null);
  assert.equal(proxyRoute('/claude/../v1/messages'), null);
});

test('claude: the request goes on unchanged, with the key and the beta header added', async () => {
  const calls = upstreams();
  try {
    const e = env();
    const body = ask({ output_config: { effort: 'low' } });
    const res = await worker.fetch(send('/claude/svengelska/v1/messages?beta=true', {
      body, headers: { 'x-api-key': 'via-worker', 'anthropic-version': '2026-10-21', 'anthropic-beta': 'server-side-fallback-2026-07-01' },
    }), e);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).content[0].text, 'Hej');
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages?beta=true');
    assert.equal(calls[0].headers['x-api-key'], 'sk-test', 'the phone\'s placeholder key is replaced');
    assert.equal(calls[0].headers['anthropic-version'], '2026-10-21');
    assert.equal(calls[0].headers['anthropic-beta'], 'server-side-fallback-2026-07-01');
    assert.deepEqual(calls[0].body, body);
    // A million tokens each way on Haiku: 0.10 + 0.50 dollars.
    assert.ok(Math.abs((await spentToday(e, 'svengelska')) - 0.6) < 1e-9);
    assert.equal(await spentToday(e, 'italiano'), 0, 'each app has its own budget');
  } finally { calls.restore(); }
});

test('claude: a streamed answer reaches the phone whole and is booked from its usage events', async () => {
  const calls = upstreams({ claude: () => new Response(STREAM, { headers: { 'Content-Type': 'text/event-stream' } }) });
  try {
    const e = env();
    const res = await worker.fetch(send('/claude/italiano/v1/messages', { body: ask({ model: 'claude-opus-5-5', stream: true }) }), e);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    assert.equal(await res.text(), STREAM);
    // Opus: (1000 + 2000 × 0.1) × $4 + 500 × $20, per million.
    assert.ok(Math.abs((await spentToday(e, 'italiano')) - (1200 * 4 + 500 * 20) / 1e6) < 1e-9);
  } finally { calls.restore(); }
});

test('claude: requests outside the app\'s ceilings never reach Anthropic', async () => {
  const calls = upstreams();
  try {
    const refused = async (app, body) => {
      const res = await worker.fetch(send(`/claude/${app}/v1/messages`, { body }), env());
      const said = await res.json();
      assert.equal(said.type, 'error', 'errors look like Anthropic\'s own');
      assert.equal(res.headers.get('X-Should-Retry'), 'false');
      return [res.status, said.error.message];
    };
    assert.deepEqual(await refused('svengelska', ask({ model: 'claude-fable-5-2' })), [400, 'model not allowed for this app: claude-fable-5-2']);
    assert.equal((await refused('svengelska', ask({ model: 'claude-sonnet-5-5' })))[0], 400, 'svengelska has no Sonnet');
    assert.equal((await refused('svengelska', ask({ max_tokens: 32000 })))[0], 400);
    assert.equal((await refused('italiano', ask({ max_tokens: 64000 })))[0], 400);
    assert.equal((await refused('italiano', ask({ max_tokens: undefined })))[0], 400);
    assert.deepEqual(await refused('italiano', ask({ tools: [{ type: 'web_search_20260318', name: 'web_search' }] })), [400, 'field not allowed here: tools']);
    assert.equal((await refused('italiano', ask({ speed: 'fast' })))[0], 400);
    assert.equal((await refused('italiano', ask({ fallbacks: [{ model: 'claude-fable-5-2' }] })))[0], 400);
    assert.equal((await refused('bromsfri', ask()))[0], 404, 'an app that is not listed');
    assert.equal(calls.length, 0);
    assert.equal(claudeProblem(ask({ fallbacks: 'default', system: 'x', thinking: { type: 'adaptive' } }), APPS.svengelska), null);
    assert.equal(claudeProblem(ask({ model: 'claude-opus-5-5', max_tokens: 32000, stream: true, fallbacks: [{ model: 'claude-sonnet-5-5' }] }), APPS.italiano), null);
  } finally { calls.restore(); }
});

test('claude: other paths, methods and origins are refused', async () => {
  const calls = upstreams();
  try {
    const e = env();
    assert.equal((await worker.fetch(send('/claude/italiano/v1/models/claude-opus-5-5', { method: 'GET' }), e)).status, 404);
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages/batches', { body: ask() }), e)).status, 404);
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages', { body: ask(), origin: 'https://evil.example' }), e)).status, 403);
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages', { body: ask(), origin: null }), e)).status, 403);
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages', { body: '{nope' }), e)).status, 400);
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages', { body: ask() }), env({ VOICE_CACHE: undefined }))).status, 500, 'no bucket, no budget, no service');
    assert.equal(calls.length, 0);
  } finally { calls.restore(); }
});

test('the preflight allows the headers the SDK asks to send', async () => {
  const pre = await worker.fetch(new Request('https://w.example/claude/italiano/v1/messages?beta=true', {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'anthropic-beta,anthropic-version,x-api-key,x-stainless-lang' },
  }), env());
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('Access-Control-Allow-Headers'), 'anthropic-beta,anthropic-version,x-api-key,x-stainless-lang');
  const evil = await worker.fetch(new Request('https://w.example/claude/italiano/v1/messages', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), env());
  assert.equal(evil.status, 403);
});

test('the daily budget closes an app until tomorrow, and only that app', async () => {
  const calls = upstreams();
  try {
    const e = env();
    // Each fake answer costs $0.60 on Haiku; svengelska has $2 a day.
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await worker.fetch(send('/claude/svengelska/v1/messages', { body: ask() }), e)).status);
    assert.deepEqual(codes, [200, 200, 200, 200, 429, 429]);
    assert.equal(calls.length, 4);
    const closed = await worker.fetch(send('/claude/svengelska/v1/messages', { body: ask() }), e);
    assert.equal((await closed.json()).error.type, 'budget_error', 'so the app can say what is wrong');
    assert.equal(closed.headers.get('X-Should-Retry'), 'false');
    // Speech draws on the same budget; the other app has its own.
    const speech = await worker.fetch(send('/tts/svengelska/v1/text-to-speech/v1', { body: { text: 'horse', model_id: 'eleven_multilingual_v2' } }), e);
    assert.equal(speech.status, 429);
    assert.equal((await speech.json()).detail.status, 'budget_error');
    assert.equal((await worker.fetch(send('/claude/italiano/v1/messages', { body: ask() }), e)).status, 200);
    const health = await (await worker.fetch(send('/health', { method: 'GET' }), e)).json();
    assert.deepEqual(health.apps.svengelska, { spentUsd: 2.4, dailyUsd: 2, uploadedMb: 0 });
    assert.equal(health.geminiKey, true);
  } finally { calls.restore(); }
});

test('the per-IP rate limit, and upstream errors, cost nothing', async () => {
  const calls = upstreams({ claude: () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, { status: 529 }) });
  try {
    const e = env({ AI_LIMIT: fakeLimiter(1) });
    const first = await worker.fetch(send('/claude/italiano/v1/messages', { body: ask() }), e);
    assert.equal(first.status, 529, 'Anthropic\'s own error is passed on');
    assert.equal((await first.json()).error.type, 'overloaded_error');
    const second = await worker.fetch(send('/claude/italiano/v1/messages', { body: ask() }), e);
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error.type, 'rate_limit_error');
    assert.equal(await spentToday(e, 'italiano'), 0);
  } finally { calls.restore(); }
});

test('speech: read once, then served from R2 to everybody', async () => {
  const calls = upstreams();
  try {
    const e = env({ TTS_LIMIT: fakeLimiter(1) });
    const say = text => send('/tts/svengelska/v1/text-to-speech/voiceA?output_format=mp3_44100_64', { body: { text, model_id: 'eleven_multilingual_v2' } });
    const r1 = await worker.fetch(say('although'), e);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('Content-Type'), 'audio/mpeg');
    assert.equal(r1.headers.get('X-Source'), 'elevenlabs');
    assert.equal(new TextDecoder().decode(await r1.arrayBuffer()), 'MP3:although');
    assert.equal(calls[0].headers['xi-api-key'], 'xi-test');
    assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/text-to-speech/voiceA?output_format=mp3_44100_64');
    const spent = await spentToday(e, 'svengelska');
    assert.ok(Math.abs(spent - 8 * 0.0001) < 1e-9, 'eight characters');

    // The same word again: from the cache, free, and not held back by the rate limit.
    const r2 = await worker.fetch(say('although'), e);
    assert.equal(r2.headers.get('X-Source'), 'cache');
    assert.equal(new TextDecoder().decode(await r2.arrayBuffer()), 'MP3:although');
    assert.equal(calls.length, 1);
    assert.equal(await spentToday(e, 'svengelska'), spent);
    assert.ok([...e.VOICE_CACHE.store.keys()].some(k => k.startsWith('svengelska/voiceA/eleven_multilingual_v2/')));

    // A new word is a new reading, and that one the rate limit stops.
    assert.equal((await worker.fetch(say('though'), e)).status, 429);
    // Another voice, model, format or app is another clip.
    const other = await worker.fetch(send('/tts/italiano/v1/text-to-speech/voiceA?output_format=mp3_44100_64', { body: { text: 'although', model_id: 'eleven_multilingual_v2' } }), env());
    assert.equal(other.headers.get('X-Source'), 'elevenlabs');
  } finally { calls.restore(); }
});

test('speech: voices are listed, bad requests and upstream errors are passed back in ElevenLabs\' shape', async () => {
  const calls = upstreams({ ttsStatus: 401 });
  try {
    const e = env();
    const voices = await worker.fetch(send('/tts/italiano/v1/voices', { method: 'GET' }), e);
    assert.deepEqual(await voices.json(), { voices: [{ voice_id: 'v1', name: 'Sia' }] });
    assert.equal((await worker.fetch(send('/tts/italiano/v1/user/subscription', { method: 'GET' }), e)).status, 404, 'the account is not shown');

    const bad = async (path, body) => {
      const res = await worker.fetch(send(path, { body }), e);
      return [res.status, (await res.json()).detail.message];
    };
    assert.equal((await bad('/tts/italiano/v1/text-to-speech/v1', { text: '', model_id: 'eleven_v3' }))[0], 400);
    assert.equal((await bad('/tts/italiano/v1/text-to-speech/v1', { text: 'x'.repeat(5001), model_id: 'eleven_v3' }))[0], 400);
    assert.equal((await bad('/tts/italiano/v1/text-to-speech/v1?output_format=pcm_44100', { text: 'ciao', model_id: 'eleven_v3' }))[0], 400);
    assert.equal((await bad('/tts/italiano/v1/text-to-speech/..%2Fuser', { text: 'ciao', model_id: 'eleven_v3' }))[0], 404);
    const calledBefore = calls.length;
    assert.deepEqual(await bad('/tts/italiano/v1/text-to-speech/v1', { text: 'ciao', model_id: 'eleven_v3' }), [401, 'no credits']);
    assert.equal(calls.length, calledBefore + 1);
    assert.equal(await spentToday(e, 'italiano'), 0);
    assert.equal(e.VOICE_CACHE.store.size, 0, 'a failed reading is not cached');
  } finally { calls.restore(); }
});

const MP3 = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1]);
const put = (path, bytes, headers = {}) => new Request(`https://w.example${path}`, { method: 'PUT', headers: { Origin: ORIGIN, ...headers }, body: bytes });

test('uploads: a clip the app already has fills the cache, and the request for it is then free', async () => {
  const calls = upstreams();
  try {
    const e = env();
    const text = 'Il gatto è sul tavolo.';
    const up = await worker.fetch(put('/tts/italiano/v1/clips/voiceA?model_id=eleven_v3&output_format=mp3_44100_64', MP3, { 'X-Clip-Text': encodeURIComponent(text) }), e);
    assert.equal(up.status, 201);
    assert.deepEqual(await up.json(), { stored: true });
    assert.equal(up.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(await uploadedToday(e, 'italiano'), MP3.byteLength);

    const say = await worker.fetch(send('/tts/italiano/v1/text-to-speech/voiceA?output_format=mp3_44100_64', { body: { text, model_id: 'eleven_v3', language_code: 'it' } }), e);
    assert.equal(say.headers.get('X-Source'), 'cache');
    assert.deepEqual(new Uint8Array(await say.arrayBuffer()), MP3);
    assert.equal(calls.length, 0, 'ElevenLabs is never asked');
    assert.equal(await spentToday(e, 'italiano'), 0);

    // Uploads fill gaps; they never replace a clip that is there.
    const again = await worker.fetch(put('/tts/italiano/v1/clips/voiceA?model_id=eleven_v3&output_format=mp3_44100_64', new Uint8Array([0xff, 0xfb, 9]), { 'X-Clip-Text': encodeURIComponent(text) }), e);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { stored: false });
  } finally { calls.restore(); }
});

test('speech: a clip read with v3 is served for v4, never read again or replaced', async () => {
  const calls = upstreams();
  try {
    const e = env();
    const say = (text, model_id) => worker.fetch(send('/tts/italiano/v1/text-to-speech/voiceA?output_format=mp3_44100_64', { body: { text, model_id, language_code: 'it' } }), e);
    await say('Ciao!', 'eleven_v3');
    assert.equal(calls.length, 1);
    const keys = [...e.VOICE_CACHE.store.keys()].filter(k => !k.startsWith('_meta/'));

    const old = await say('Ciao!', 'eleven_v4');
    assert.equal(old.headers.get('X-Source'), 'cache');
    assert.equal(old.headers.get('X-Clip-Model'), 'eleven_v3');
    assert.equal(new TextDecoder().decode(await old.arrayBuffer()), 'MP3:Ciao!');
    assert.equal(calls.length, 1, 'ElevenLabs is not asked again');
    assert.deepEqual([...e.VOICE_CACHE.store.keys()].filter(k => !k.startsWith('_meta/')), keys, 'nothing new is stored');

    // Words that have no clip yet are read with v4.
    const fresh = await say('Grazie!', 'eleven_v4');
    assert.equal(fresh.headers.get('X-Source'), 'elevenlabs');
    assert.equal(fresh.headers.get('X-Clip-Model'), 'eleven_v4');
    assert.equal(calls[1].body.model_id, 'eleven_v4');
    // A v4 clip is never taken for a v3 request.
    assert.equal((await say('Grazie!', 'eleven_v3')).headers.get('X-Source'), 'elevenlabs');
  } finally { calls.restore(); }
});

test('uploads: only mp3, with its text, within the size and the daily allowance', async () => {
  const e = env();
  const clip = (bytes, headers = { 'X-Clip-Text': 'hello' }, query = '?model_id=eleven_v3&output_format=mp3_44100_64') =>
    worker.fetch(put(`/tts/svengelska/v1/clips/voiceA${query}`, bytes, headers), e).then(r => r.status);
  assert.equal(await clip(PNG), 415);
  assert.equal(await clip(MP3, {}), 400);
  assert.equal(await clip(MP3, { 'X-Clip-Text': '%E0%A4%A' }), 400);
  assert.equal(await clip(MP3, undefined, '?model_id=../x'), 400);
  assert.equal(await clip(MP3, undefined, '?model_id=eleven_v3&output_format=pcm_16000'), 400);
  assert.equal(await clip(new Uint8Array(4 * 1024 * 1024 + 1).fill(0xff)), 413);
  assert.equal(await clip(new Uint8Array()), 400);
  assert.equal((await worker.fetch(put('/tts/nope/v1/clips/voiceA?model_id=m', MP3, { 'X-Clip-Text': 'x' }), e)).status, 404);
  assert.equal((await worker.fetch(put('/tts/svengelska/v1/clips/voiceA?model_id=m', MP3, { 'X-Clip-Text': 'x', Origin: 'https://evil.example' }), e)).status, 403);
  assert.equal(e.VOICE_CACHE.store.size, 0);

  e.VOICE_CACHE.store.set(`_meta/upload/svengelska/${new Date().toISOString().slice(0, 10)}`, String(300 * 1024 * 1024));
  assert.equal(await clip(MP3), 429);
  e.UPLOAD_LIMIT = fakeLimiter(0);
  assert.equal(await clip(MP3, { 'X-Clip-Text': 'other' }), 429);
});

test('files: italiano keeps a cover per book, written once; other kinds and apps are refused', async () => {
  const e = env();
  const cover = (bytes, type = 'image/png', path = '/files/italiano/covers/book-1') => worker.fetch(put(path, bytes, { 'Content-Type': type }), e);
  assert.equal((await cover(PNG)).status, 201);
  const got = await worker.fetch(send('/files/italiano/covers/book-1', { method: 'GET' }), e);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('Content-Type'), 'image/png');
  assert.deepEqual(new Uint8Array(await got.arrayBuffer()), PNG);

  // Anyone may publish, so nobody may replace: the first cover stays.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1]);
  const again = await cover(jpeg, 'image/jpeg');
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { stored: false });
  const now = await worker.fetch(send('/files/italiano/covers/book-1', { method: 'GET' }), e);
  assert.equal(now.headers.get('Content-Type'), 'image/png');

  assert.equal((await cover(PNG, 'image/jpeg', '/files/italiano/covers/book-2')).status, 415, 'the bytes must be what the type says');
  assert.equal((await cover(MP3, 'audio/mpeg', '/files/italiano/covers/book-2')).status, 415);
  assert.equal((await cover(PNG, 'image/png', '/files/italiano/songs/book-1')).status, 404);
  assert.equal((await cover(PNG, 'image/png', '/files/svengelska/covers/book-1')).status, 404);
  assert.equal((await cover(PNG, 'image/png', '/files/italiano/covers/../x')).status, 404);
  assert.equal((await worker.fetch(send('/files/italiano/covers/missing', { method: 'GET' }), e)).status, 404);
  assert.equal((await worker.fetch(send('/files/italiano/covers', { method: 'GET' }), e)).status, 404, 'covers are not listed');
});

const TEXT = (id, extra = {}) => ({
  id,
  title: 'Il caffè',
  sv: 'Kaffet',
  nota: '',
  level: 2,
  source: 'ai',
  sentences: [{ it: 'Bevo un caffè.', sv: 'Jag dricker en kaffe.' }],
  lexicon: { caffè: { sv: 'kaffe' } },
  question: { sv: 'Vad dricker hen?', options: ['kaffe', 'te'], answer: 0 },
  ...extra,
});
const BOOK = (id, extra = {}) => ({
  id,
  title: 'La gita',
  sv: 'Utflykten',
  names: ['Gino'],
  lexicon: {},
  own: { topic: 'en utflykt', level: 3, createdAt: 1, cast: 'Gino', plan: [] },
  chapters: [{ n: 1, pages: [TEXT('p1', { level: undefined })], songs: [] }],
  ...extra,
});
/** Runs a test with italiano's review switched on or off, and puts it back afterwards. */
const withReview = (on, fn) => async () => {
  const before = APPS.italiano.review;
  APPS.italiano.review = on;
  try { await fn(); } finally { APPS.italiano.review = before; }
};
const publish = (e, kind, id, body, headers = {}) => worker.fetch(send(`/files/italiano/${kind}/${id}`, { method: 'PUT', body, headers }), e);

test('shared texts: anyone publishes, once; the list shows id, level and title', withReview(false, async () => {
  const e = env();
  assert.equal((await publish(e, 'texts', 'ai-1', TEXT('ai-1'))).status, 201);
  assert.equal((await publish(e, 'texts', 'ai-2', TEXT('ai-2', { level: 5, title: 'Perché è così?' }))).status, 201);
  assert.equal((await publish(e, 'texts', 'ai-3', TEXT('ai-3', { level: 7 }))).status, 201);

  // The same id again is no error and changes nothing.
  const twice = await publish(e, 'texts', 'ai-1', TEXT('ai-1', { title: 'Altro' }));
  assert.equal(twice.status, 200);
  assert.deepEqual(await twice.json(), { stored: false, status: 'published' });

  const listed = await worker.fetch(send('/files/italiano/texts', { method: 'GET' }), e);
  assert.equal(listed.status, 200);
  const { items } = await listed.json();
  assert.deepEqual(items.map(i => [i.id, i.level, i.title]), [['ai-1', 2, 'Il caffè'], ['ai-2', 5, 'Perché è così?'], ['ai-3', 7, 'Il caffè']], 'every page, accents intact');
  assert.ok(items.every(i => /^\d{4}-/.test(i.createdAt)));

  const got = await worker.fetch(send('/files/italiano/texts/ai-2', { method: 'GET' }), e);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('Content-Type'), 'application/json');
  assert.equal((await got.json()).title, 'Perché è così?');
  assert.equal((await worker.fetch(send('/files/italiano/texts/missing', { method: 'GET' }), e)).status, 404);
}));

test('shared texts and books: what the app cannot read is refused', withReview(false, async () => {
  const e = env();
  const status = (kind, id, body, headers) => publish(e, kind, id, body, headers).then(r => r.status);
  assert.equal(await status('texts', 'ai-1', TEXT('ai-2')), 400, 'the id must match the path');
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1', { level: null })), 400, 'a pasted text has no level and is not published');
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1', { level: 8 })), 400);
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1', { sentences: [] })), 400);
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1', { question: undefined })), 400);
  assert.equal(await status('texts', 'ai-1', 'not json'), 400);
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1'), { 'Content-Type': 'text/plain' }), 415);
  assert.equal(await status('texts', 'ai-1', TEXT('ai-1', { padding: 'x'.repeat(256 * 1024) })), 413);
  assert.equal(await status('books', 'b-1', BOOK('b-1', { own: undefined })), 400, 'only own books');
  assert.equal(await status('books', 'b-1', BOOK('b-1', { chapters: [{ n: 1, pages: [{ id: 'p' }], songs: [] }] })), 400);
  assert.equal(e.VOICE_CACHE.store.size, 0);

  assert.equal(await status('books', 'b-1', BOOK('b-1')), 201);
  const { items } = await (await worker.fetch(send('/files/italiano/books', { method: 'GET' }), e)).json();
  assert.deepEqual(items.map(i => [i.id, i.level, i.title]), [['b-1', 3, 'La gita']]);
  assert.equal((await worker.fetch(send('/files/svengelska/texts', { method: 'GET' }), e)).status, 404);
  assert.equal((await worker.fetch(send('/files/italiano/texts', { method: 'PUT', body: {} }), e)).status, 404);
}));

test('shared texts: with review on, what is published waits and is neither listed nor served', withReview(true, async () => {
  const e = env();
  assert.equal((await publish(e, 'texts', 'ai-1', TEXT('ai-1'))).status, 201);
  const { items } = await (await worker.fetch(send('/files/italiano/texts', { method: 'GET' }), e)).json();
  assert.deepEqual(items, []);
  assert.equal((await worker.fetch(send('/files/italiano/texts/ai-1', { method: 'GET' }), e)).status, 404);
}));

test('shared texts count against the upload allowance', async () => {
  const e = env({ UPLOAD_LIMIT: fakeLimiter(0) });
  assert.equal((await publish(e, 'texts', 'ai-1', TEXT('ai-1'))).status, 429);
  assert.equal(e.VOICE_CACHE.store.size, 0);
});

test('the preflight allows PUT and the clip text header', async () => {
  const res = await worker.fetch(new Request('https://w.example/tts/svengelska/v1/clips/voiceA', {
    method: 'OPTIONS',
    headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'x-clip-text' },
  }), env());
  assert.equal(res.status, 204);
  assert.match(res.headers.get('Access-Control-Allow-Methods'), /PUT/);
  assert.equal(res.headers.get('Access-Control-Allow-Headers'), 'x-clip-text');
});

test('speech: fields that would change the sound are refused, so a cached clip always fits', async () => {
  const e = env();
  const res = await worker.fetch(send('/tts/svengelska/v1/text-to-speech/voiceA', { body: { text: 'hi', model_id: 'eleven_v3', voice_settings: { speed: 2 } } }), e);
  assert.equal(res.status, 400);
});

test('images: only for apps and models that are listed, one flat charge each', async () => {
  const calls = upstreams();
  try {
    const e = env();
    const draw = (app, model) => send(`/gemini/${app}/v1beta/models/${model}:generateContent`, { body: { contents: [{ parts: [{ text: 'Una valigia blu' }] }] } });
    const res = await worker.fetch(draw('italiano', 'gemini-3.1-flash-image'), e);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).candidates[0].content.parts[0].inlineData.data, 'AAAA');
    assert.equal(calls[0].headers['x-goog-api-key'], 'g-test');
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-image:generateContent');
    assert.equal(await spentToday(e, 'italiano'), 0.15);

    assert.equal((await worker.fetch(draw('svengelska', 'gemini-3.1-flash-image'), e)).status, 400, 'svengelska draws nothing');
    assert.equal((await worker.fetch(draw('italiano', 'veo-9'), e)).status, 400);
    assert.equal((await worker.fetch(send('/gemini/italiano/v1beta/models?pageSize=1', { method: 'GET' }), e)).status, 404);
    const noKey = await worker.fetch(draw('italiano', 'gemini-3.1-flash-image'), env({ GEMINI_API_KEY: undefined }));
    assert.equal(noKey.status, 500);
    assert.equal((await noKey.json()).error.message, 'GEMINI_API_KEY missing');
    assert.equal(calls.length, 1);
  } finally { calls.restore(); }
});

test('usage: read from a stream in any chunking, priced with the cache discounts', async () => {
  const chunked = size => new ReadableStream({
    start(c) {
      const bytes = new TextEncoder().encode(STREAM);
      for (let i = 0; i < bytes.length; i += size) c.enqueue(bytes.slice(i, i + size));
      c.close();
    },
  });
  for (const size of [1, 7, 4096]) {
    const u = await streamUsage(chunked(size));
    assert.deepEqual([u.model, u.input_tokens, u.cache_read_input_tokens, u.output_tokens], ['claude-opus-5-5', 1000, 2000, 500]);
  }
  assert.equal(claudeCost({ model: 'claude-haiku-5-5', input_tokens: 1e6, cache_creation_input_tokens: 1e6 }), 0.1 + 0.125);
  assert.equal(claudeCost({ input_tokens: 1e6 }, 'claude-sonnet-5-5'), 2, 'falls back on the model that was asked for');
  assert.equal(claudeCost({ model: 'claude-somebody-else', output_tokens: 1e6 }, 'nope'), 25, 'an unknown model is booked high');
  assert.equal(claudeCost(null, 'claude-opus-5-5'), 0);
});
