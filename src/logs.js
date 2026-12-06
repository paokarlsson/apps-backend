// Drive logs that a user sends on purpose, one log at a time, for calibrating
// the app (Bromsfri körning: "Skicka till utvecklaren"). Nothing is sent
// without the user pressing the button. Stored in R2 under
// logs/<app>/<anonId>/<logId>.<gps|nogps>.json[.gz].
//
//   PUT    /logs/<app>/<anonId>/<logId>?gps=1|0   the log, JSON or gzipped JSON
//   GET    /logs/<app>/<anonId>                   what is stored for this ID
//   DELETE /logs/<app>/<anonId>                   removes all of it
//
// Every request carries X-Delete-Key: a random secret the phone made together
// with its anonymous ID. The first upload for an ID stores a hash of it, and
// after that only the same key can add to, list or remove that ID's logs.
// Without it, anybody who learned an ID could delete someone else's logs.
import { LOG_APPS } from './apps.js';

const ROUTE_RE = /^\/logs\/([a-z0-9][a-z0-9-]{0,39})\/([A-Z0-9]{4}-[A-Z0-9]{4})(?:\/([A-Za-z0-9-]{1,80}))?$/;
const KEY_RE = /^[a-f0-9]{32,128}$/;

export function logsRoute(pathname) {
  const m = ROUTE_RE.exec(pathname);
  return m ? { app: m[1], anonId: m[2], logId: m[3] || null } : null;
}

export async function logs(route, request, url, env, cors) {
  const fail = (status, error) => new Response(JSON.stringify({ error }), { status, headers: { 'Content-Type': 'application/json', ...cors } });
  const ok = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors } });
  const app = LOG_APPS[route.app];
  if (!app) return fail(404, 'not found');
  if (!env.VOICE_CACHE) return fail(500, 'the log store (R2) is not bound');
  const key = request.headers.get('X-Delete-Key') || '';
  if (!KEY_RE.test(key)) return fail(401, 'missing or bad X-Delete-Key');

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (env.LOG_LIMIT && !(await env.LOG_LIMIT.limit({ key: ip })).success) return fail(429, 'slow down');

  const owner = await ownerOf(env, route);
  const hash = await sha256(key);
  if (owner && owner !== hash) return fail(403, 'wrong key for this ID');
  const prefix = `logs/${route.app}/${route.anonId}/`;

  if (request.method === 'PUT' && route.logId) {
    const gps = url.searchParams.get('gps');
    if (gps !== '1' && gps !== '0') return fail(400, 'gps must be 1 or 0');
    const len = Number(request.headers.get('Content-Length') || 0);
    if (len > app.maxBytes) return fail(413, 'log too large');
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.length) return fail(400, 'empty log');
    if (bytes.length > app.maxBytes) return fail(413, 'log too large');
    const gz = bytes[0] === 0x1f && bytes[1] === 0x8b;
    if (!gz && !looksLikeJson(bytes)) return fail(400, 'not JSON or gzipped JSON');
    if ((await uploadedLogsToday(env, route.app)) + bytes.length > app.dailyBytes) {
      return fail(429, 'the daily allowance for logs is used up; it opens again at midnight UTC');
    }
    if (!owner) await env.VOICE_CACHE.put(ownerKey(route), hash);
    const name = `${route.logId}.${gps === '1' ? 'gps' : 'nogps'}.json${gz ? '.gz' : ''}`;
    await env.VOICE_CACHE.put(prefix + name, bytes, {
      httpMetadata: { contentType: gz ? 'application/gzip' : 'application/json' },
      customMetadata: { gps, uploadedAt: new Date().toISOString() },
    });
    await addLogBytes(env, route.app, bytes.length);
    return ok({ ok: true, name, bytes: bytes.length });
  }

  if (route.logId) return fail(405, 'method not allowed');

  if (request.method === 'GET') {
    const items = (await listAll(env, prefix)).map(o => ({
      name: o.key.slice(prefix.length), bytes: o.size, gps: o.customMetadata?.gps === '1', uploadedAt: o.customMetadata?.uploadedAt || null,
    }));
    return ok({ anonId: route.anonId, logs: items });
  }

  if (request.method === 'DELETE') {
    const keys = (await listAll(env, prefix)).map(o => o.key);
    for (let i = 0; i < keys.length; i += 1000) await env.VOICE_CACHE.delete(keys.slice(i, i + 1000));
    if (owner) await env.VOICE_CACHE.delete(ownerKey(route));
    return ok({ ok: true, deleted: keys.length });
  }

  return fail(405, 'method not allowed');
}

const ownerKey = route => `_meta/log-owner/${route.app}/${route.anonId}`;

async function ownerOf(env, route) {
  const obj = await env.VOICE_CACHE.get(ownerKey(route));
  return obj ? (await obj.text()).trim() : null;
}

async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await env.VOICE_CACHE.list({ prefix, cursor, include: ['customMetadata'] });
    out.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

function looksLikeJson(bytes) {
  for (const b of bytes.subarray(0, 16)) {
    if (b === 0x20 || b === 0x0a || b === 0x0d || b === 0x09) continue;
    return b === 0x7b; // {
  }
  return false;
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const logBytesKey = app => `_meta/logs/${app}/${new Date().toISOString().slice(0, 10)}`;

/** Bytes of logs the app has received today (UTC). */
export async function uploadedLogsToday(env, app) {
  const obj = await env.VOICE_CACHE.get(logBytesKey(app));
  return obj ? Number(await obj.text()) || 0 : 0;
}

async function addLogBytes(env, app, n) {
  await env.VOICE_CACHE.put(logBytesKey(app), String((await uploadedLogsToday(env, app)) + n));
}
