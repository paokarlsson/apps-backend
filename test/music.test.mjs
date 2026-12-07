import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { musicKey, musicRoute, parseRange } from '../src/music.js';
import { FakeR2, fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const FILE = 'casa-0a1b2c3d';
const SONG = Uint8Array.from({ length: 1000 }, (_, i) => i % 256);

const env = (extra = {}) => {
  const bucket = new FakeR2();
  bucket.store.set(musicKey('cantabile', FILE), SONG);
  return { ALLOWED_ORIGINS: ORIGIN, VOICE_CACHE: bucket, ...extra };
};
const get = (path, { method = 'GET', range, origin } = {}) => new Request(`https://w.example${path}`, {
  method,
  headers: { ...(range ? { Range: range } : {}), ...(origin ? { Origin: origin } : {}) },
});
const PATH = `/music/cantabile/${FILE}.mp3`;
const bytes = async res => new Uint8Array(await res.arrayBuffer());

test('music routes: an app, a song id and an 8-digit hash', () => {
  assert.deepEqual(musicRoute(PATH), { app: 'cantabile', file: FILE });
  assert.equal(musicRoute('/music/cantabile/casa.mp3'), null, 'the hash is required');
  assert.equal(musicRoute('/music/cantabile/../x-0a1b2c3d.mp3'), null);
  assert.equal(musicRoute('/music/cantabile/Casa-0a1b2c3d.mp3'), null);
});

test('ranges: start-end, start-, the last n bytes, and what cannot be served', () => {
  assert.equal(parseRange(null, 1000), null);
  assert.deepEqual(parseRange('bytes=0-99', 1000), { offset: 0, length: 100 });
  assert.deepEqual(parseRange('bytes=900-', 1000), { offset: 900, length: 100 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { offset: 900, length: 100 });
  assert.deepEqual(parseRange('bytes=-5000', 1000), { offset: 0, length: 1000 });
  assert.deepEqual(parseRange('bytes=990-5000', 1000), { offset: 990, length: 10 });
  assert.equal(parseRange('bytes=1000-', 1000), 'bad');
  assert.equal(parseRange('bytes=50-10', 1000), 'bad');
  assert.equal(parseRange('bytes=0-1,5-9', 1000), 'bad', 'one range only');
  assert.equal(parseRange('items=0-1', 1000), null, 'not about bytes: the whole file');
});

test('music: the whole song without Range, cached for ever, no Origin needed', async () => {
  const res = await worker.fetch(get(PATH), env());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'audio/mpeg');
  assert.equal(res.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(res.headers.get('Content-Length'), '1000');
  assert.match(res.headers.get('Cache-Control'), /immutable/);
  assert.deepEqual(await bytes(res), SONG);
});

test('music: a range gives 206 with Content-Range', async () => {
  const e = env();
  const res = await worker.fetch(get(PATH, { range: 'bytes=100-199' }), e);
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), 'bytes 100-199/1000');
  assert.equal(res.headers.get('Content-Length'), '100');
  assert.deepEqual(await bytes(res), SONG.slice(100, 200));

  const tail = await worker.fetch(get(PATH, { range: 'bytes=-10' }), e);
  assert.equal(tail.headers.get('Content-Range'), 'bytes 990-999/1000');
  assert.deepEqual(await bytes(tail), SONG.slice(990));

  const past = await worker.fetch(get(PATH, { range: 'bytes=1000-' }), e);
  assert.equal(past.status, 416);
  assert.equal(past.headers.get('Content-Range'), 'bytes */1000');
});

test('music: HEAD gives the size without the song', async () => {
  const res = await worker.fetch(get(PATH, { method: 'HEAD' }), env());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Length'), '1000');
  assert.equal((await res.arrayBuffer()).byteLength, 0);
});

test('music: an allowed origin gets CORS, a foreign one is refused', async () => {
  const e = env();
  const ok = await worker.fetch(get(PATH, { origin: ORIGIN }), e);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.equal((await worker.fetch(get(PATH, { origin: 'https://evil.example' }), e)).status, 403);
});

test('music: unknown songs and apps, other methods, and the rate limit', async () => {
  const e = env();
  assert.equal((await worker.fetch(get('/music/cantabile/resta-0a1b2c3d.mp3'), e)).status, 404);
  assert.equal((await worker.fetch(get(`/music/italiano/${FILE}.mp3`), e)).status, 404);
  assert.equal((await worker.fetch(get(PATH, { method: 'PUT' }), e)).status, 405);
  const limited = env({ MUSIC_LIMIT: fakeLimiter(1) });
  assert.equal((await worker.fetch(get(PATH), limited)).status, 200);
  assert.equal((await worker.fetch(get(PATH), limited)).status, 429);
});
