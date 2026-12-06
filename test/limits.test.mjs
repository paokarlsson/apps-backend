import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { parseTile, parseMaxspeed, compactTile, overpassQuery, getTile, TILE_MAX_AGE_DAYS } from '../src/limits.js';
import { FakeR2, fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const OVERPASS = {
  elements: [
    { type: 'way', tags: { highway: 'primary', maxspeed: '60' }, geometry: [{ lat: 59.33001234, lon: 18.06 }, { lat: 59.334, lon: 18.06 }] },
    { type: 'way', tags: { highway: 'residential', maxspeed: 'SE:urban', oneway: 'yes' }, geometry: [{ lat: 59.331, lon: 18.061 }, { lat: 59.331, lon: 18.065 }] },
    { type: 'way', tags: { highway: 'secondary', 'maxspeed:forward': '70', 'maxspeed:backward': '50' }, geometry: [{ lat: 59.332, lon: 18.07 }, { lat: 59.333, lon: 18.071 }] },
    { type: 'way', tags: { highway: 'service' }, geometry: [{ lat: 59.335, lon: 18.07 }, { lat: 59.335, lon: 18.071 }] },
    { type: 'way', tags: { highway: 'tertiary' }, geometry: [{ lat: 59.335, lon: 18.07 }] }, // too short
    { type: 'node', lat: 59.33, lon: 18.06 },
  ],
};

function fakeOverpass({ status = 200, body = OVERPASS } = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body, headers: init?.headers });
    if (status !== 200) return new Response('busy', { status });
    return Response.json(body);
  };
  calls.restore = () => { globalThis.fetch = real; };
  return calls;
}
const env = (extra = {}) => ({ ALLOWED_ORIGINS: ORIGIN, VOICE_ID: 'v', VOICE_CACHE: new FakeR2(), OVERPASS_URL: 'https://overpass.test/api/interpreter', ...extra });
const get = (tile, origin = ORIGIN) => new Request(`https://w.example/limits?tile=${tile}`, { headers: origin ? { Origin: origin } : {} });

test('tile names are validated', () => {
  assert.deepEqual(parseTile('5933_903'), { i: 5933, j: 903, key: '5933_903' });
  assert.deepEqual(parseTile('-12_-3').key, '-12_-3');
  for (const bad of ['', '5933', '5933_903_1', 'a_b', '99999_1', '1_99999', '59.33_18.06', null]) assert.equal(parseTile(bad), null, String(bad));
  assert.match(overpassQuery(parseTile('5933_903')), /59\.3300,18\.0600,59\.3400,18\.0800/);
});

test('maxspeed tags, Swedish zones and miles per hour', () => {
  assert.equal(parseMaxspeed('50'), 50);
  assert.equal(parseMaxspeed('SE:urban'), 50);
  assert.equal(parseMaxspeed('SE:rural'), 70);
  assert.equal(parseMaxspeed('SE:zone30'), 30);
  assert.equal(parseMaxspeed('30 mph'), 48);
  assert.equal(parseMaxspeed('60;40'), 40);
  assert.equal(parseMaxspeed('signals'), null);
});

test('Overpass answer is compacted: limits per direction, one-way, rounded geometry', () => {
  const t = compactTile(parseTile('5933_903'), OVERPASS);
  assert.equal(t.ways.length, 4);
  assert.deepEqual(t.ways[0], { f: 60, b: 60, o: 0, g: [59.33001, 18.06, 59.334, 18.06] });
  assert.equal(t.ways[1].o, 1);
  assert.equal(t.ways[1].f, 50);
  assert.equal(t.ways[2].f, 70);
  assert.equal(t.ways[2].b, 50);
  assert.equal(t.ways[3].f, null);
});

test('/limits: fetched once from Overpass, then served from R2', async () => {
  const calls = fakeOverpass();
  try {
    const e = env();
    const r1 = await worker.fetch(get('5933_903'), e);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('X-Source'), 'overpass');
    assert.equal(r1.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    const d = await r1.json();
    assert.equal(d.tile, '5933_903');
    assert.equal(d.ways.length, 4);
    assert.match(decodeURIComponent(calls[0].body), /way\[highway~/);
    assert.match(calls[0].headers['User-Agent'], /the-driver/);
    const r2 = await worker.fetch(get('5933_903'), e);
    assert.equal(r2.headers.get('X-Source'), 'cache');
    assert.equal(calls.length, 1);
    assert.ok([...e.VOICE_CACHE.store.keys()].includes('limits/v1/5933_903.json'));
  } finally { calls.restore(); }
});

test('/limits: old tiles are refreshed, and kept if Overpass is down', async () => {
  const e = env();
  const old = new Date(Date.now() - (TILE_MAX_AGE_DAYS + 1) * 86400000).toISOString().slice(0, 10);
  e.VOICE_CACHE.store.set('limits/v1/5933_903.json', JSON.stringify({ v: 1, tile: '5933_903', at: old, ways: [] }));
  let calls = fakeOverpass({ status: 504 });
  try {
    const r = await worker.fetch(get('5933_903'), e);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('X-Source'), 'stale');
  } finally { calls.restore(); }
  calls = fakeOverpass();
  try {
    const r = await worker.fetch(get('5933_903'), e);
    assert.equal(r.headers.get('X-Source'), 'overpass');
    assert.equal((await r.json()).ways.length, 4);
  } finally { calls.restore(); }
});

test('/limits: refuses strangers, bad tiles, floods; 503 when no map data', async () => {
  const calls = fakeOverpass({ status: 500 });
  try {
    assert.equal((await worker.fetch(get('5933_903', 'https://evil.example'), env())).status, 403);
    assert.equal((await worker.fetch(get('5933_903', null), env())).status, 403);
    assert.equal((await worker.fetch(get('59.33_18.06'), env())).status, 400);
    assert.equal((await worker.fetch(get('5933_903'), env())).status, 503);
    const e = env({ LIMITS_LIMIT: fakeLimiter(1) });
    calls.restore();
    const ok = fakeOverpass();
    try {
      assert.equal((await worker.fetch(get('5933_903'), e)).status, 200);
      assert.equal((await worker.fetch(get('5933_904'), e)).status, 429);
    } finally { ok.restore(); }
  } finally { calls.restore(); }
});

test('falls through the Overpass servers until one answers', async () => {
  const tried = [];
  const fetchImpl = async url => { tried.push(url); return tried.length < 3 ? new Response('x', { status: 429 }) : Response.json(OVERPASS); };
  const r = await getTile({}, null, parseTile('1_1'), { fetchImpl, endpoints: ['a', 'b', 'c'] });
  assert.deepEqual(tried, ['a', 'b', 'c']);
  assert.equal(JSON.parse(r.text).ways.length, 4);
});
