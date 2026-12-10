import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { APPS } from '../src/apps.js';
import { adminRoute } from '../src/moderation.js';
import { spentToday, spentTodayByIp } from '../src/proxy.js';
import { FakeR2, fakeLimiter } from './helpers.mjs';

const ORIGIN = 'https://paokarlsson.github.io';
const TOKEN = 'test-admin-token';
const env = (extra = {}) => ({ ALLOWED_ORIGINS: ORIGIN, ADMIN_TOKEN: TOKEN, ANTHROPIC_API_KEY: 'sk-test', VOICE_CACHE: new FakeR2(), ...extra });
const call = (e, path, { method = 'GET', body, origin = ORIGIN, token, ip } = {}) => worker.fetch(new Request(`https://w.example${path}`, {
  method,
  headers: {
    ...(body ? { 'Content-Type': 'application/json' } : {}),
    ...(origin ? { Origin: origin } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(ip ? { 'CF-Connecting-IP': ip } : {}),
  },
  body: body === undefined ? undefined : JSON.stringify(body),
}), e);
const adminCall = (e, path, method = 'GET') => call(e, path, { method, origin: null, token: TOKEN });

const TEXT = id => ({
  id,
  title: 'Il caffè',
  level: 2,
  sentences: [{ it: 'Bevo un caffè.', sv: 'Jag dricker en kaffe.' }],
  lexicon: { caffè: { sv: 'kaffe' } },
  question: { sv: 'Vad dricker hen?', options: ['kaffe', 'te'], answer: 0 },
});
const BOOK = id => ({
  id,
  title: 'La gita',
  names: ['Gino'],
  own: { level: 3, plan: [] },
  chapters: [{ n: 1, pages: [{ ...TEXT('p1'), level: undefined }], songs: [] }],
});
const publish = (e, kind, id, body) => call(e, `/files/italiano/${kind}/${id}`, { method: 'PUT', body });
const listed = async (e, kind = 'texts') => (await call(e, `/files/italiano/${kind}`)).json();

test('italiano: what readers publish is listed at once, without review', () => {
  assert.equal(APPS.italiano.review, false);
  assert.ok(APPS.italiano.autoHideReports > 0);
  assert.ok(APPS.italiano.dailyUsdPerIp > 0 && APPS.italiano.dailyUsdPerIp < APPS.italiano.dailyUsd);
});

test('admin routes', () => {
  assert.deepEqual(adminRoute('/admin/italiano/texts'), { app: 'italiano', kind: 'texts', id: null, action: null });
  assert.deepEqual(adminRoute('/admin/italiano/books/b-1/approve'), { app: 'italiano', kind: 'books', id: 'b-1', action: 'approve' });
  assert.equal(adminRoute('/admin/italiano/texts/a/erase'), null);
});

test('admin: without the token, or with a wrong one, the routes do not exist', async () => {
  const e = env();
  await publish(e, 'texts', 'ai-1', TEXT('ai-1'));
  assert.equal((await call(e, '/admin/italiano/texts')).status, 404);
  assert.equal((await call(e, '/admin/italiano/texts', { token: 'wrong' })).status, 404);
  assert.equal((await call(env({ ADMIN_TOKEN: '' }), '/admin/italiano/texts', { token: 'x' })).status, 404);
  assert.equal((await call(e, '/admin/italiano/texts/ai-1/approve', { method: 'POST', token: 'wrong' })).status, 404);
  assert.equal((await adminCall(e, '/admin/italiano/texts')).status, 200);
});

/** Runs a test with italiano's review switched on, and puts it back afterwards. */
const withReview = fn => async () => {
  const before = APPS.italiano.review;
  APPS.italiano.review = true;
  try { await fn(); } finally { APPS.italiano.review = before; }
};

test('admin: pending, approved and listed; removed, gone, named under removed, never again', withReview(async () => {
  const e = env();
  const sent = await publish(e, 'texts', 'ai-1', TEXT('ai-1'));
  assert.equal(sent.status, 201);
  assert.deepEqual(await sent.json(), { stored: true, status: 'pending' }, 'so the app can say it waits');
  assert.deepEqual((await listed(e)).items, []);

  const pending = await (await adminCall(e, '/admin/italiano/texts?status=pending')).json();
  assert.deepEqual(pending.items.map(i => [i.id, i.status, i.title, i.reports]), [['ai-1', 'pending', 'Il caffè', 0]]);
  const shown = await adminCall(e, '/admin/italiano/texts/ai-1');
  assert.equal(shown.headers.get('X-Status'), 'pending');
  assert.equal((await shown.json()).title, 'Il caffè');

  assert.equal((await adminCall(e, '/admin/italiano/texts/ai-1/approve', 'POST')).status, 200);
  assert.deepEqual((await listed(e)).items.map(i => i.id), ['ai-1']);
  assert.equal((await call(e, '/files/italiano/texts/ai-1')).status, 200);

  assert.equal((await adminCall(e, '/admin/italiano/texts/ai-1/remove', 'POST')).status, 200);
  const after = await listed(e);
  assert.deepEqual(after.items, []);
  assert.deepEqual(after.removed, ['ai-1']);
  assert.equal((await call(e, '/files/italiano/texts/ai-1')).status, 404);
  const again = await publish(e, 'texts', 'ai-1', TEXT('ai-1'));
  assert.deepEqual(await again.json(), { stored: false, status: 'removed' }, 'a removed id cannot be published again');
  assert.equal((await adminCall(e, '/admin/italiano/texts/ai-1/approve', 'POST')).status, 409);
  assert.equal((await adminCall(e, '/admin/italiano/texts/missing/approve', 'POST')).status, 404);
}));

test('admin: removing a book takes its cover; a cover alone can be removed so that it is drawn again', async () => {
  const e = env();
  await publish(e, 'books', 'b-1', BOOK('b-1'));
  e.VOICE_CACHE.store.set('italiano/files/covers/b-1', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  e.VOICE_CACHE.store.set('italiano/files/covers/fixed-book', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  assert.equal((await adminCall(e, '/admin/italiano/books/b-1/remove', 'POST')).status, 200);
  assert.equal(e.VOICE_CACHE.store.has('italiano/files/covers/b-1'), false);
  assert.equal((await adminCall(e, '/admin/italiano/covers/fixed-book/approve', 'POST')).status, 400);
  assert.equal((await adminCall(e, '/admin/italiano/covers/fixed-book/remove', 'POST')).status, 200);
  assert.equal(e.VOICE_CACHE.store.has('italiano/files/covers/fixed-book'), false);
});

test('reports: counted for the owner, and enough of them hide the item again', withReview(async () => {
  const e = env();
  await publish(e, 'texts', 'ai-1', TEXT('ai-1'));
  assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST', body: { reason: 'spam' } })).status, 404, 'only what is published');
  await adminCall(e, '/admin/italiano/texts/ai-1/approve', 'POST');

  const limit = APPS.italiano.autoHideReports;
  for (let i = 0; i < limit - 1; i++) {
    assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST', body: { reason: 'x'.repeat(2000) } })).status, 201);
  }
  let items = (await (await adminCall(e, '/admin/italiano/texts')).json()).items;
  assert.equal(items[0].reports, limit - 1);
  assert.equal(items[0].status, 'published');
  const kept = [...e.VOICE_CACHE.store.entries()].find(([k]) => k.startsWith('italiano/reports/texts/ai-1/'));
  assert.equal(JSON.parse(kept[1]).reason.length, 500, 'the reason is cut short');

  assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST' })).status, 201, 'a report without a reason counts');
  items = (await (await adminCall(e, '/admin/italiano/texts')).json()).items;
  assert.equal(items[0].status, 'pending');
  assert.equal(items[0].hiddenBy, 'reports');
  assert.deepEqual((await listed(e)).items, []);

  // Approved again after a look, it is listed again.
  await adminCall(e, '/admin/italiano/texts/ai-1/approve', 'POST');
  assert.deepEqual((await listed(e)).items.map(i => i.id), ['ai-1']);
}));

test('reports: the origin check, other kinds and the rate limit', async () => {
  const e = env({ REPORT_LIMIT: fakeLimiter(1) });
  await publish(e, 'texts', 'ai-1', TEXT('ai-1'));
  await adminCall(e, '/admin/italiano/texts/ai-1/approve', 'POST');
  assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST', origin: 'https://evil.example' })).status, 403);
  assert.equal((await call(e, '/files/italiano/report/covers/ai-1', { method: 'POST' })).status, 404);
  assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST' })).status, 201);
  assert.equal((await call(e, '/files/italiano/report/texts/ai-1', { method: 'POST' })).status, 429);
});

test('the per-visitor budget: one visitor runs out, others go on; no IP is stored', async () => {
  const real = globalThis.fetch;
  // Every answer costs $0.30 on Haiku: half a million tokens each way.
  globalThis.fetch = async () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Hej' }], usage: { input_tokens: 500_000, output_tokens: 500_000 } });
  try {
    const e = env({ IP_SALT: 'salt' });
    const ask = { model: 'claude-haiku-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'Hej' }] };
    const one = ip => call(e, '/claude/italiano/v1/messages', { method: 'POST', body: ask, ip });
    const share = APPS.italiano.dailyUsdPerIp;
    let answered = 0;
    let stop;
    for (let i = 0; i < 20 && !stop; i++) {
      const res = await one('203.0.113.7');
      if (res.status === 200) answered++;
      else stop = res;
    }
    assert.equal(answered, Math.ceil(share / 0.3 - 1e-9), `answers until the share of $${share} is spent`);
    assert.equal(stop.status, 429);
    const body = await stop.json();
    assert.equal(body.error.type, 'budget_error');
    assert.match(body.error.message, /your share/);
    assert.equal((await one('198.51.100.2')).status, 200, 'another visitor goes on');
    assert.ok(Math.abs((await spentTodayByIp(e, 'italiano', '203.0.113.7')) - answered * 0.3) < 1e-9);
    assert.ok(Math.abs((await spentToday(e, 'italiano')) - (answered + 1) * 0.3) < 1e-9);
    assert.ok([...e.VOICE_CACHE.store.keys()].every(k => !k.includes('203.0.113.7')), 'no raw IP in any key');
  } finally { globalThis.fetch = real; }
});
