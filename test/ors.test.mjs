import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { orsRoute, routeProblem, searchProblem } from '../src/ors.js';
import { fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const DIRECTIONS = '/ors/bromsfri/openrouteservice/v2/directions/driving-car/geojson';
const env = (extra = {}) => ({ ALLOWED_ORIGINS: ORIGIN, ORS_API_KEY: 'ors-test', ...extra });
const send = (path, { method = 'GET', body, origin = ORIGIN, headers = {} } = {}) => new Request(`https://w.example${path}`, {
  method,
  headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? { Origin: origin } : {}), ...headers },
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const trip = (extra = {}) => ({ coordinates: [[18.0649, 59.3326], [18.07, 59.334]], elevation: true, instructions: false, units: 'm', ...extra });

/** Fake HeiGIT. Returns the call log. */
function heigit({ status = 200 } = {}) {
  const calls = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null });
    if (status !== 200) return Response.json({ error: { code: 2004, message: 'quota' } }, { status });
    if (String(url).includes('/directions/')) return Response.json({ features: [{ geometry: { coordinates: [[18.06, 59.33, 20]] } }] }, { headers: { 'Content-Type': 'application/geo+json' } });
    return Response.json({ features: [{ properties: { label: 'Kungsgatan, Stockholm' }, geometry: { coordinates: [18.06, 59.33] } }] });
  };
  calls.restore = () => { globalThis.fetch = real; };
  return calls;
}

test('ors routes: only /ors/<app>/…', () => {
  assert.deepEqual(orsRoute(DIRECTIONS), { app: 'bromsfri', rest: '/openrouteservice/v2/directions/driving-car/geojson' });
  assert.equal(orsRoute('/ors/bromsfri'), null);
  assert.equal(orsRoute('/ors/../pelias'), null);
});

test('a route goes to HeiGIT with the Worker key, and the answer comes back unchanged', async () => {
  const calls = heigit();
  try {
    const res = await worker.fetch(send(DIRECTIONS, { method: 'POST', body: trip({ bearings: [[90, 45], []] }) }), env());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(res.headers.get('Content-Type'), 'application/geo+json');
    assert.deepEqual((await res.json()).features[0].geometry.coordinates, [[18.06, 59.33, 20]]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers.Authorization, 'ors-test');
    assert.deepEqual(calls[0].body.bearings, [[90, 45], []]);
  } finally { calls.restore(); }
});

test('a search keeps its query and gets the key', async () => {
  const calls = heigit();
  try {
    const q = '?text=Kungsg&boundary.country=SE&focus.point.lat=59.3326&focus.point.lon=18.0649';
    const res = await worker.fetch(send(`/ors/bromsfri/pelias/v1/autocomplete${q}`), env());
    assert.equal(res.status, 200);
    assert.equal(calls[0].url, `https://api.heigit.org/pelias/v1/autocomplete${q}`);
    assert.equal(calls[0].headers.Authorization, 'ors-test');
    const res2 = await worker.fetch(send('/ors/bromsfri/pelias/v1/search?text=Kungsgatan&boundary.country=SE&size=10'), env());
    assert.equal(res2.status, 200);
  } finally { calls.restore(); }
});

test("HeiGIT's own errors pass through, so the app can tell quota from a missing route", async () => {
  const calls = heigit({ status: 429 });
  try {
    const res = await worker.fetch(send(DIRECTIONS, { method: 'POST', body: trip() }), env());
    assert.equal(res.status, 429);
    assert.equal((await res.json()).error.message, 'quota');
  } finally { calls.restore(); }
});

test('refused without forwarding: wrong origin, app, path, method, fields or size', async () => {
  const calls = heigit();
  try {
    const cases = [
      [send(DIRECTIONS, { method: 'POST', body: trip(), origin: 'https://evil.example' }), 403],
      [send(DIRECTIONS, { method: 'POST', body: trip(), origin: null }), 403],
      [send('/ors/italiano/openrouteservice/v2/directions/driving-car/geojson', { method: 'POST', body: trip() }), 404],
      [send('/ors/bromsfri/openrouteservice/v2/directions/driving-hgv/geojson', { method: 'POST', body: trip() }), 404],
      [send('/ors/bromsfri/openrouteservice/v2/matrix/driving-car', { method: 'POST', body: trip() }), 404],
      [send(DIRECTIONS), 404],
      [send('/ors/bromsfri/pelias/v1/search?text=x', { method: 'POST', body: {} }), 404],
      [send(DIRECTIONS, { method: 'POST', body: trip({ alternative_routes: { target_count: 3 } }) }), 400],
      [send(DIRECTIONS, { method: 'POST', body: trip({ coordinates: [[18, 59], [18.1, 59.1], [18.2, 59.2]] }) }), 400],
      [send(DIRECTIONS, { method: 'POST', body: 'not json' }), 400],
      [send(DIRECTIONS, { method: 'POST', body: trip({ units: 'x'.repeat(5000) }) }), 413],
      [send('/ors/bromsfri/pelias/v1/search?text='), 400],
      [send('/ors/bromsfri/pelias/v1/search?text=x&api_key=mine'), 400],
      [send('/ors/bromsfri/pelias/v1/search?text=x&size=500'), 400],
    ];
    for (const [req, status] of cases) {
      const res = await worker.fetch(req, env());
      assert.equal(res.status, status, `${req.method} ${req.url}`);
    }
    assert.equal(calls.length, 0);
  } finally { calls.restore(); }
});

test('without the secret it says so', async () => {
  const res = await worker.fetch(send(DIRECTIONS, { method: 'POST', body: trip() }), env({ ORS_API_KEY: undefined }));
  assert.equal(res.status, 500);
  assert.match((await res.json()).error.message, /ORS_API_KEY/);
});

test('per-IP rate limit', async () => {
  const calls = heigit();
  try {
    const e = env({ ORS_LIMIT: fakeLimiter(2) });
    const go = () => worker.fetch(send('/ors/bromsfri/pelias/v1/search?text=Kungsgatan'), e);
    assert.equal((await go()).status, 200);
    assert.equal((await go()).status, 200);
    const third = await go();
    assert.equal(third.status, 429);
    assert.equal(third.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    assert.equal(calls.length, 2);
  } finally { calls.restore(); }
});

test('checks', () => {
  assert.equal(routeProblem(trip()), null);
  assert.match(routeProblem(trip({ coordinates: [[200, 59], [18, 59]] })), /coordinates/);
  assert.match(routeProblem([1, 2]), /bad json/);
  assert.equal(searchProblem(new URLSearchParams('text=Ume%C3%A5&layers=address')), null);
  assert.match(searchProblem(new URLSearchParams('text=x&sources=osm')), /sources/);
});

test('health shows the key and the rate limit', async () => {
  const res = await worker.fetch(send('/health'), env({ ORS_LIMIT: fakeLimiter() }));
  const h = await res.json();
  assert.equal(h.orsKey, true);
  assert.equal(h.orsRateLimit, true);
});
