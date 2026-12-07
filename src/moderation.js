// What readers publish for each other (texts and books, see proxy.js) can be
// reported by readers, and approved or removed by the owner.
//
//   POST /files/<app>/report/<kind>/<id>                 a reader reports a published item
//
//   GET  /admin/<app>/<kind>[?status=pending]            the owner's list, with reports
//   GET  /admin/<app>/<kind>/<id>                        one item, whatever its status
//   POST /admin/<app>/<kind>/<id>/approve                pending → published
//   POST /admin/<app>/<kind>/<id>/remove                 any → removed
//
// The admin routes want `Authorization: Bearer <ADMIN_TOKEN>` (a Worker secret)
// and answer 404 without it, as if they did not exist. They are meant for
// scripts/review.mjs, not for a browser.
//
// A removed text or book stays as an empty object with status «removed»: uploads
// are written once, so its id can never be published again, and the public list
// names it under `removed` so that the apps delete their copies. A removed cover
// is deleted, so that the app draws a new one.
import { APPS } from './apps.js';

const ADMIN = /^\/admin\/([a-z0-9][a-z0-9-]{0,39})\/([a-z]{1,20})(?:\/([A-Za-z0-9_-]{1,80})(?:\/(approve|remove))?)?$/;
const STATUSES = ['pending', 'published', 'removed'];
const REASON_MAX = 500;

/** {app, kind, id, action} when the path is an admin route, else null. */
export function adminRoute(pathname) {
  const m = ADMIN.exec(pathname);
  return m && { app: m[1], kind: m[2], id: m[3] || null, action: m[4] || null };
}

const sharedKey = (app, kind, id) => `${app}/files/${kind}/${id}`;
const reportPrefix = (app, kind, id) => `${app}/reports/${kind}/${id}/`;

function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

/** True when the request carries the admin token. Compared in constant time. */
export async function isAdmin(request, env) {
  const token = env.ADMIN_TOKEN;
  if (!token) return false;
  const got = /^Bearer (.+)$/.exec(request.headers.get('Authorization') || '')?.[1] || '';
  // Hash both sides, so the comparison is over equal lengths whatever was sent.
  const [a, b] = await Promise.all([got, token].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export async function admin(route, request, url, env) {
  const notFound = () => json({ error: 'not found' }, 404);
  if (!(await isAdmin(request, env))) return notFound();
  const app = APPS[route.app];
  if (!app || !env.VOICE_CACHE) return notFound();
  const shared = route.kind in (app.shared || {});
  const ownFile = (app.files || []).includes(route.kind);
  if (!shared && !ownFile) return notFound();

  if (!route.id) {
    if (request.method !== 'GET' || !shared) return notFound();
    const status = url.searchParams.get('status') || 'all';
    if (status !== 'all' && !STATUSES.includes(status)) return json({ error: 'status must be pending, published, removed or all' }, 400);
    return json({ items: await adminList(env, route.app, route.kind, status) });
  }

  const key = sharedKey(route.app, route.kind, route.id);
  if (!route.action) {
    if (request.method !== 'GET') return notFound();
    const obj = await env.VOICE_CACHE.get(key);
    if (!obj) return notFound();
    return new Response(obj.body, {
      status: 200,
      headers: {
        'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Status': obj.customMetadata?.status || '',
      },
    });
  }

  if (request.method !== 'POST') return notFound();
  if (ownFile) {
    // Covers: only removal, and the file goes, so that the app draws a new one.
    if (route.action !== 'remove') return json({ error: 'only remove for this kind' }, 400);
    if (!(await env.VOICE_CACHE.head(key))) return notFound();
    await env.VOICE_CACHE.delete(key);
    return json({ id: route.id, status: 'deleted' });
  }
  const obj = await env.VOICE_CACHE.get(key);
  if (!obj) return notFound();
  const meta = obj.customMetadata || {};
  if (route.action === 'approve') {
    if (meta.status === 'removed') return json({ error: 'a removed item cannot be approved' }, 409);
    await setStatus(env, key, obj, 'published');
    return json({ id: route.id, status: 'published' });
  }
  await env.VOICE_CACHE.put(key, new Uint8Array(0), {
    httpMetadata: { contentType: obj.httpMetadata?.contentType || 'application/json' },
    customMetadata: { ...meta, status: 'removed', removedAt: new Date().toISOString() },
  });
  // A book's cover goes with it.
  if (route.kind === 'books' && (app.files || []).includes('covers')) {
    await env.VOICE_CACHE.delete(sharedKey(route.app, 'covers', route.id));
  }
  return json({ id: route.id, status: 'removed' });
}

/** Writes the object again with a new status. R2 has no way to change metadata alone. */
async function setStatus(env, key, obj, status, extra = {}) {
  const meta = { ...(obj.customMetadata || {}), status, ...extra };
  if (status === 'published') delete meta.hiddenBy;
  await env.VOICE_CACHE.put(key, await obj.arrayBuffer(), {
    httpMetadata: obj.httpMetadata || { contentType: 'application/json' },
    customMetadata: meta,
  });
}

/** Every item of a kind, with its status and how many times it has been reported. */
async function adminList(env, app, kind, status) {
  const items = [];
  const prefix = `${app}/files/${kind}/`;
  let cursor;
  do {
    const page = await env.VOICE_CACHE.list({ prefix, cursor, include: ['customMetadata'] });
    for (const obj of page.objects) {
      const meta = obj.customMetadata || {};
      if (status !== 'all' && meta.status !== status) continue;
      const id = obj.key.slice(prefix.length);
      let title = '';
      try { title = decodeURIComponent(meta.title || ''); } catch { /* left empty */ }
      items.push({
        id,
        status: meta.status || '',
        level: Number(meta.level) || null,
        title,
        createdAt: meta.createdAt || '',
        reports: (await reportsFor(env, app, kind, id)).length,
        ...(meta.hiddenBy ? { hiddenBy: meta.hiddenBy } : {}),
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return items;
}

/** The keys of the reports on one item. */
async function reportsFor(env, app, kind, id) {
  const keys = [];
  let cursor;
  do {
    const page = await env.VOICE_CACHE.list({ prefix: reportPrefix(app, kind, id), cursor });
    keys.push(...page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/**
 * POST /files/<app>/report/<kind>/<id>: a reader reports something published. The reason is
 * kept; the reader's IP is only used for the rate limit. With `autoHideReports` set for the
 * app, an item with that many reports goes back to pending until the owner has looked at it.
 */
export async function report({ route, request, env, cors, app, fail, ip }, kind, id) {
  if (request.method !== 'POST' || !(kind in (app.shared || {}))) return fail(404, 'not found');
  if (env.REPORT_LIMIT && !(await env.REPORT_LIMIT.limit({ key: ip })).success) return fail(429, 'slow down', 'rate');
  const key = sharedKey(route.app, kind, id);
  const obj = await env.VOICE_CACHE.get(key);
  if (!obj || obj.customMetadata?.status !== 'published') return fail(404, 'not found');
  let reason = '';
  const text = await request.text();
  if (text.length > 16 * REASON_MAX) return fail(413, 'report too large');
  try {
    const body = JSON.parse(text);
    if (typeof body?.reason === 'string') reason = body.reason.slice(0, REASON_MAX);
  } catch { /* a report without a reason still counts */ }
  const at = new Date().toISOString();
  const rand = crypto.getRandomValues(new Uint32Array(1))[0].toString(36);
  await env.VOICE_CACHE.put(`${reportPrefix(route.app, kind, id)}${at}-${rand}`, JSON.stringify({ reason, at }), {
    httpMetadata: { contentType: 'application/json' },
  });
  const limit = app.autoHideReports;
  if (limit > 0 && (await reportsFor(env, route.app, kind, id)).length >= limit) {
    await setStatus(env, key, obj, 'pending', { hiddenBy: 'reports' });
  }
  return new Response(JSON.stringify({ reported: true }), { status: 201, headers: { 'Content-Type': 'application/json', ...cors } });
}
