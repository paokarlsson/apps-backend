import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import worker from '../src/index.js';
import { logsRoute, uploadedLogsToday } from '../src/logs.js';
import { LOG_APPS } from '../src/apps.js';
import { FakeR2, fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const KEY = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const env = (extra = {}) => ({ ALLOWED_ORIGINS: ORIGIN, VOICE_CACHE: new FakeR2(), ...extra });
const call = (e, path, { method = 'GET', body, key = KEY, origin = ORIGIN } = {}) => worker.fetch(new Request(`https://w.example${path}`, {
  method,
  headers: { ...(origin ? { Origin: origin } : {}), ...(key ? { 'X-Delete-Key': key } : {}) },
  body,
}), e);
const LOG = JSON.stringify({ app: 'bromsfri-korning', samples: { rows: [[0, 0, 59.3, 18.0, 50]] } });

test('logsRoute: app, anonymous ID and log ID', () => {
  assert.deepEqual(logsRoute('/logs/bromsfri/K7F3-92QX/drive-2026-12-06T10-00-00-000Z'), { app: 'bromsfri', anonId: 'K7F3-92QX', logId: 'drive-2026-12-06T10-00-00-000Z' });
  assert.deepEqual(logsRoute('/logs/bromsfri/K7F3-92QX'), { app: 'bromsfri', anonId: 'K7F3-92QX', logId: null });
  assert.equal(logsRoute('/logs/bromsfri/k7f3-92qx'), null);
  assert.equal(logsRoute('/logs/bromsfri/K7F3-92QX/../x'), null);
  assert.equal(logsRoute('/logs/Bromsfri/K7F3-92QX'), null);
});

test('a log is stored, gzipped or plain, and counted against the day', async () => {
  const e = env();
  let res = await call(e, '/logs/bromsfri/K7F3-92QX/drive-1?gps=1', { method: 'PUT', body: LOG });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).name, 'drive-1.gps.json');
  const gz = gzipSync(LOG);
  res = await call(e, '/logs/bromsfri/K7F3-92QX/drive-2?gps=0', { method: 'PUT', body: gz });
  assert.equal(res.status, 200);
  assert.ok(e.VOICE_CACHE.store.has('logs/bromsfri/K7F3-92QX/drive-1.gps.json'));
  assert.ok(e.VOICE_CACHE.store.has('logs/bromsfri/K7F3-92QX/drive-2.nogps.json.gz'));
  assert.equal(e.VOICE_CACHE.meta.get('logs/bromsfri/K7F3-92QX/drive-2.nogps.json.gz').contentType, 'application/gzip');
  assert.equal(await uploadedLogsToday(e, 'bromsfri'), LOG.length + gz.length);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('only the key that sent the first log may add, list or delete', async () => {
  const e = env();
  await call(e, '/logs/bromsfri/K7F3-92QX/drive-1?gps=1', { method: 'PUT', body: LOG });
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX/drive-2?gps=1', { method: 'PUT', body: LOG, key: OTHER })).status, 403);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX', { key: OTHER })).status, 403);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX', { method: 'DELETE', key: OTHER })).status, 403);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX', { key: null })).status, 401);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX', { key: 'short' })).status, 401);
  assert.ok(e.VOICE_CACHE.store.has('logs/bromsfri/K7F3-92QX/drive-1.gps.json'));
  // The key itself is never stored, only its hash
  assert.ok(![...e.VOICE_CACHE.store.values()].some(v => v === KEY));
});

test('list and delete everything for an ID, across several pages', async () => {
  const e = env();
  for (let i = 0; i < 5; i++) await call(e, `/logs/bromsfri/K7F3-92QX/drive-${i}?gps=${i % 2}`, { method: 'PUT', body: LOG });
  await call(e, '/logs/bromsfri/ZZZZ-2222/drive-0?gps=1', { method: 'PUT', body: LOG, key: OTHER });
  let res = await call(e, '/logs/bromsfri/K7F3-92QX');
  const list = await res.json();
  assert.equal(list.logs.length, 5);
  assert.deepEqual(list.logs.map(l => l.gps), [false, true, false, true, false]);
  assert.ok(list.logs.every(l => l.bytes === LOG.length && l.uploadedAt));
  res = await call(e, '/logs/bromsfri/K7F3-92QX', { method: 'DELETE' });
  assert.equal((await res.json()).deleted, 5);
  assert.equal([...e.VOICE_CACHE.store.keys()].filter(k => k.includes('K7F3-92QX')).length, 0);
  // Somebody else's logs stay
  assert.ok(e.VOICE_CACHE.store.has('logs/bromsfri/ZZZZ-2222/drive-0.gps.json'));
  // After a delete the ID is free again, and a new key may use it
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX/drive-9?gps=0', { method: 'PUT', body: LOG, key: OTHER })).status, 200);
});

test('refuses what is not a log', async () => {
  const e = env();
  const put = (path, body, opts) => call(e, path, { method: 'PUT', body, ...opts });
  assert.equal((await put('/logs/bromsfri/K7F3-92QX/drive-1?gps=1', 'hello')).status, 400);
  assert.equal((await put('/logs/bromsfri/K7F3-92QX/drive-1?gps=yes', LOG)).status, 400);
  assert.equal((await put('/logs/bromsfri/K7F3-92QX/drive-1?gps=1', '')).status, 400);
  assert.equal((await put('/logs/other-app/K7F3-92QX/drive-1?gps=1', LOG)).status, 404);
  assert.equal((await put('/logs/bromsfri/K7F3-92QX/drive-1?gps=1', LOG, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX/drive-1', { method: 'DELETE' })).status, 405);
  const big = new Uint8Array(LOG_APPS.bromsfri.maxBytes + 1).fill(0x20);
  big[big.length - 1] = 0x7b;
  assert.equal((await put('/logs/bromsfri/K7F3-92QX/drive-1?gps=1', big)).status, 413);
  assert.equal([...e.VOICE_CACHE.store.keys()].filter(k => k.startsWith('logs/')).length, 0);
});

test('per-IP rate limit and the daily allowance', async () => {
  let e = env({ LOG_LIMIT: fakeLimiter(1) });
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX/drive-1?gps=1', { method: 'PUT', body: LOG })).status, 200);
  assert.equal((await call(e, '/logs/bromsfri/K7F3-92QX/drive-2?gps=1', { method: 'PUT', body: LOG })).status, 429);
  e = env();
  await e.VOICE_CACHE.put(`_meta/logs/bromsfri/${new Date().toISOString().slice(0, 10)}`, String(LOG_APPS.bromsfri.dailyBytes - 10));
  const res = await call(e, '/logs/bromsfri/K7F3-92QX/drive-1?gps=1', { method: 'PUT', body: LOG });
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /daily allowance/);
});

test('preflight allows DELETE and the key header', async () => {
  const res = await worker.fetch(new Request('https://w.example/logs/bromsfri/K7F3-92QX', {
    method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'x-delete-key' },
  }), env());
  assert.equal(res.status, 204);
  assert.match(res.headers.get('Access-Control-Allow-Methods'), /DELETE/);
  assert.match(res.headers.get('Access-Control-Allow-Headers'), /x-delete-key/);
});
