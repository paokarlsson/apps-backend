// Music for cantabile: the songs' own mp3 files, kept in R2 and handed out one
// song at a time when it is played.
//
//   GET  /music/<app>/<song-id>-<hash8>.mp3     the song, with Range support
//   HEAD /music/<app>/<song-id>-<hash8>.mp3     its size and type
//
// The files are uploaded by the owner with Wrangler from cantabile's rig
// (`python3 bibliotek.py ladda-upp`), never through the Worker, so this route
// only reads. The name carries the first 8 hex digits of the file's SHA-256:
// a song that is made again gets a new name, so an answer can be cached for
// ever.
//
// A plain <audio src> sends no Origin, so this route is open to any request
// without one. A request with an Origin that is not allowed (another site
// using the files with crossorigin) gets 403. That stops hotlinking from
// pages, not downloads with curl, which is accepted: these are the owner's
// own recordings.
import { MUSIC_APPS } from './apps.js';

const ROUTE = /^\/music\/([a-z0-9][a-z0-9-]{0,39})\/([a-z0-9][a-z0-9-]{0,79}-[0-9a-f]{8})\.mp3$/;

/** {app, file} when the path is a music route, else null. */
export function musicRoute(pathname) {
  const m = ROUTE.exec(pathname);
  return m && { app: m[1], file: m[2] };
}

/** Where a song lives in R2. */
export const musicKey = (app, file) => `${app}/music/${file}.mp3`;

/**
 * The byte range a Range header asks for, as R2 wants it ({offset, length}), against a file
 * of `size` bytes. null means the whole file (no header, or one that is not about bytes),
 * 'bad' a range that cannot be served (416). Only one range: multipart answers are not made.
 */
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return header.trim().startsWith('bytes=') ? 'bad' : null;
  if (m[1] === '') {
    // The last n bytes.
    const n = Number(m[2]);
    if (!(n > 0) || size === 0) return 'bad';
    const length = Math.min(n, size);
    return { offset: size - length, length };
  }
  const start = Number(m[1]);
  if (start >= size) return 'bad';
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (end < start) return 'bad';
  return { offset: start, length: end - start + 1 };
}

export async function music(route, request, env, cors, origin) {
  const headers = { 'Accept-Ranges': 'bytes', ...(cors || {}) };
  const answer = (status, body, extra = {}) => new Response(body, { status, headers: { ...headers, ...extra } });
  if (origin && !cors) return answer(403, 'origin not allowed', { 'Content-Type': 'text/plain' });
  if (request.method !== 'GET' && request.method !== 'HEAD') return answer(405, 'only GET and HEAD', { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' });
  if (!MUSIC_APPS.includes(route.app) || !env.VOICE_CACHE) return answer(404, 'not found', { 'Content-Type': 'text/plain' });
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (env.MUSIC_LIMIT && !(await env.MUSIC_LIMIT.limit({ key: ip })).success) {
    return answer(429, 'slow down', { 'Content-Type': 'text/plain', 'Retry-After': '60' });
  }

  const key = musicKey(route.app, route.file);
  const head = await env.VOICE_CACHE.head(key);
  if (!head) return answer(404, 'not found', { 'Content-Type': 'text/plain' });
  const size = head.size;
  const common = {
    'Content-Type': 'audio/mpeg',
    // The name changes with the content, so a song never goes stale.
    'Cache-Control': 'public, max-age=31536000, immutable',
    ...(head.httpEtag ? { ETag: head.httpEtag } : {}),
  };
  const range = parseRange(request.headers.get('Range'), size);
  if (range === 'bad') return answer(416, null, { ...common, 'Content-Range': `bytes */${size}` });

  if (request.method === 'HEAD') {
    return answer(200, null, { ...common, 'Content-Length': String(size) });
  }
  if (!range) {
    const obj = await env.VOICE_CACHE.get(key);
    if (!obj) return answer(404, 'not found', { 'Content-Type': 'text/plain' });
    return answer(200, obj.body, { ...common, 'Content-Length': String(size) });
  }
  const obj = await env.VOICE_CACHE.get(key, { range });
  if (!obj) return answer(404, 'not found', { 'Content-Type': 'text/plain' });
  return answer(206, obj.body, {
    ...common,
    'Content-Length': String(range.length),
    'Content-Range': `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`,
  });
}

/** How many songs each music app has in R2, and their size in MB. */
export async function musicStock(env) {
  const out = {};
  for (const app of MUSIC_APPS) {
    if (!env.VOICE_CACHE) { out[app] = null; continue; }
    let files = 0, bytes = 0, cursor;
    do {
      const page = await env.VOICE_CACHE.list({ prefix: `${app}/music/`, cursor });
      for (const o of page.objects) { files++; bytes += o.size || 0; }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    out[app] = { files, mb: Math.round(bytes / 1e4) / 100 };
  }
  return out;
}
