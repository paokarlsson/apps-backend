// The voice Worker: holds the Claude and ElevenLabs keys, so they never
// reach a phone. Two endpoints, both POST with JSON, both answer with
// audio/mpeg and the spoken text in the X-Line header (URL-encoded):
//
//   POST /bank  {app, kind, exclude?: [lineId]}      ready-made line, cached in R2
//   POST /live  {app, kind, event?, trip?, ...}      Claude writes a line, ElevenLabs speaks it
//   GET  /limits?tile=I_J                            speed limits for one ~1 km map tile (JSON)
//   GET  /health                                     configuration check, no secrets
//   POST/GET /ors/<app>/…                            OpenRouteService routes and search with the Worker's key (ors.js)
//   PUT/GET/DELETE /logs/<app>/<anonId>[/<logId>]     drive logs a user sends on purpose (logs.js)
//   GET/HEAD /music/<app>/<song>-<hash8>.mp3          cantabile's songs from R2, with Range (music.js)
//   GET/POST /admin/<app>/…                           review of what readers publish, ADMIN_TOKEN (moderation.js)
//
// Plus pass-through routes for the sibling apps, which keep their own prompts
// and only borrow the keys: /claude/<app>/…, /tts/<app>/…, /gemini/<app>/…
// See proxy.js and apps.js.
//
// Several apps can share one Worker and one bucket: audio is stored under
// <app>/<voice>/<model>/<hash>.mp3.
import { music, musicRoute, musicStock } from './music.js';
import { admin, adminRoute } from './moderation.js';
import { LINES, BANK_KINDS, pickLine } from './lines.js';
import { LIVE_KINDS, buildRequest, cleanLine } from './countess.js';
import { parseTile, getTile } from './limits.js';
import { proxyRoute, proxy, spentToday, uploadedToday } from './proxy.js';
import { APPS, LOG_APPS } from './apps.js';
import { orsRoute, ors } from './ors.js';
import { logsRoute, logs, uploadedLogsToday } from './logs.js';

const DEFAULTS = {
  ANTHROPIC_URL: 'https://api.anthropic.com',
  ELEVENLABS_URL: 'https://api.elevenlabs.io',
  CLAUDE_MODEL: 'claude-haiku-5-5',
  TTS_MODEL: 'eleven_v4',
  DAILY_LIVE_LIMIT: '300',
};
const cfg = (env, k) => (env[k] != null && env[k] !== '' ? String(env[k]) : DEFAULTS[k]);

const APP_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    const cors = corsHeaders(origin, env);
    if (request.method === 'OPTIONS') {
      if (!cors) return new Response(null, { status: 403 });
      // Anthropic's SDK sends a dozen headers of its own. The origin is already
      // checked, so whatever headers its page asks to send are allowed.
      const asked = request.headers.get('Access-Control-Request-Headers');
      return new Response(null, { status: 204, headers: { ...cors, ...(asked ? { 'Access-Control-Allow-Headers': asked } : {}) } });
    }
    const url = new URL(request.url);
    // Songs for <audio>, which sends no Origin: checked before the origin gate (music.js).
    const song = musicRoute(url.pathname);
    if (song) return music(song, request, env, cors, origin);
    // The owner's review routes, behind ADMIN_TOKEN rather than an origin (moderation.js).
    const adminPath = adminRoute(url.pathname);
    if (adminPath) return admin(adminPath, request, url, env);
    const route = proxyRoute(url.pathname);
    if (route) {
      if (!cors) return json({ error: 'origin not allowed' }, 403);
      return proxy(route, request, url, env, ctx, cors);
    }
    const orsPath = orsRoute(url.pathname);
    if (orsPath) {
      if (!cors) return json({ error: 'origin not allowed' }, 403);
      return ors(orsPath, request, url, env, cors);
    }
    const logRoute = logsRoute(url.pathname);
    if (logRoute) {
      if (!cors) return json({ error: 'origin not allowed' }, 403);
      return logs(logRoute, request, url, env, cors).catch(e => json({ error: e.message || 'failed' }, 500, cors));
    }
    try {
      if (url.pathname === '/health' && request.method === 'GET') {
        return json({
          ok: true,
          anthropicKey: !!env.ANTHROPIC_API_KEY,
          elevenlabsKey: !!env.ELEVENLABS_API_KEY,
          geminiKey: !!env.GEMINI_API_KEY,
          orsKey: !!env.ORS_API_KEY,
          voice: !!voiceFor(env, 'the-driver'),
          cache: !!env.VOICE_CACHE,
          rateLimit: !!env.LIVE_LIMIT,
          limitsRateLimit: !!env.LIMITS_LIMIT,
          proxyRateLimit: !!env.AI_LIMIT && !!env.TTS_LIMIT,
          orsRateLimit: !!env.ORS_LIMIT,
          apps: await appSpend(env),
          adminToken: !!env.ADMIN_TOKEN,
          ipSalt: !!env.IP_SALT,
          reportRateLimit: !!env.REPORT_LIMIT,
          musicRateLimit: !!env.MUSIC_LIMIT,
          music: await musicStock(env),
          logRateLimit: !!env.LOG_LIMIT,
          logs: await logBytes(env),
          claudeModel: cfg(env, 'CLAUDE_MODEL'),
          ttsModel: cfg(env, 'TTS_MODEL'),
          originAllowed: !!cors,
        }, 200, cors);
      }
      if (url.pathname === '/limits' && request.method === 'GET') {
        if (!cors) return json({ error: 'origin not allowed' }, 403);
        const tile = parseTile(url.searchParams.get('tile'));
        if (!tile) return json({ error: 'bad tile' }, 400, cors);
        const ip = request.headers.get('CF-Connecting-IP') || 'local';
        if (env.LIMITS_LIMIT && !(await env.LIMITS_LIMIT.limit({ key: ip })).success) {
          return json({ error: 'slow down' }, 429, cors);
        }
        const overpass = env.OVERPASS_URL ? { endpoints: [env.OVERPASS_URL] } : {};
        const { text, source } = await getTile(env, ctx, tile, overpass).catch(e => { throw httpError(503, e.message || 'map data unavailable'); });
        return new Response(text, {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=86400', 'X-Source': source, ...cors },
        });
      }
      if (request.method !== 'POST' || !['/bank', '/live'].includes(url.pathname)) {
        return json({ error: 'not found' }, 404, cors);
      }
      // Browsers always send Origin on cross-site POSTs. Anything else is refused.
      if (!cors) return json({ error: 'origin not allowed' }, 403);

      const body = await readJson(request);
      if (!body) return json({ error: 'bad json' }, 400, cors);
      const app = body.app || 'the-driver';
      if (!APP_RE.test(app)) return json({ error: 'bad app' }, 400, cors);
      const voice = voiceFor(env, app);
      if (!voice) return json({ error: 'no voice configured for this app' }, 500, cors);
      const ip = request.headers.get('CF-Connecting-IP') || 'local';

      if (url.pathname === '/bank') {
        if (!BANK_KINDS.includes(body.kind)) return json({ error: 'bad kind' }, 400, cors);
        if (env.BANK_LIMIT && !(await env.BANK_LIMIT.limit({ key: ip })).success) {
          return json({ error: 'slow down' }, 429, cors);
        }
        const exclude = Array.isArray(body.exclude) ? body.exclude.filter(x => typeof x === 'string').slice(0, 20) : [];
        const line = pickLine(body.kind, exclude, Math.random, Number(body.tripsBefore) || 0);
        const audio = await speak(env, ctx, app, voice, line.text);
        return audioResponse(audio, line.text, line.id, 'bank', cors);
      }

      // /live
      if (!LIVE_KINDS.includes(body.kind)) return json({ error: 'bad kind' }, 400, cors);
      if (env.LIVE_LIMIT && !(await env.LIVE_LIMIT.limit({ key: ip })).success) {
        return json({ error: 'slow down' }, 429, cors);
      }
      if (!(await underDailyLimit(env, ctx))) return json({ error: 'daily limit reached' }, 429, cors);
      const text = await writeLine(env, body.kind, body);
      const audio = await speak(env, ctx, app, voice, text, { cache: false });
      return audioResponse(audio, text, null, 'live', cors);
    } catch (e) {
      const status = e.status || 500;
      return json({ error: e.message || 'failed' }, status, cors);
    }
  },
};

// ---------- Helpers ----------

function corsHeaders(origin, env) {
  if (!origin) return null;
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
  const local = env.ALLOW_LOCALHOST === 'true' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (!allowed.includes(origin) && !local) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Range',
    'Access-Control-Expose-Headers': 'X-Line, X-Line-Id, X-Source, X-Clip-Model, X-Should-Retry, Retry-After, Request-Id, Content-Range, Content-Length, Accept-Ranges',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Each pass-through app's spend today against its daily budget, in dollars, and what it uploaded. */
async function appSpend(env) {
  const out = {};
  for (const [name, app] of Object.entries(APPS)) {
    out[name] = {
      spentUsd: env.VOICE_CACHE ? Math.round((await spentToday(env, name)) * 100) / 100 : null,
      dailyUsd: app.dailyUsd,
      ...(app.dailyUsdPerIp ? { dailyUsdPerIp: app.dailyUsdPerIp } : {}),
      ...(app.review ? { review: true } : {}),
      uploadedMb: env.VOICE_CACHE ? Math.round((await uploadedToday(env, name)) / 1e4) / 100 : null,
    };
  }
  return out;
}

/** Megabytes of drive logs each app has sent today. */
async function logBytes(env) {
  const out = {};
  for (const name of Object.keys(LOG_APPS)) {
    out[name] = { uploadedMb: env.VOICE_CACHE ? Math.round((await uploadedLogsToday(env, name)) / 1e4) / 100 : null };
  }
  return out;
}

function json(obj, status = 200, cors = null) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...(cors || {}) } });
}

async function readJson(request) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > 16384) return null;
  try {
    const text = await request.text();
    if (text.length > 16384) return null;
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** VOICES = {"app": "voiceId"} (JSON) for per-app voices, else VOICE_ID. */
function voiceFor(env, app) {
  if (env.VOICES) {
    try { const v = JSON.parse(env.VOICES)[app]; if (v) return v; } catch { /* ignore */ }
  }
  return env.VOICE_ID || null;
}

function audioResponse(audio, text, id, source, cors) {
  const h = {
    'Content-Type': 'audio/mpeg',
    'Cache-Control': 'no-store',
    'X-Line': encodeURIComponent(text),
    'X-Source': source,
    ...cors,
  };
  if (id) h['X-Line-Id'] = id;
  return new Response(audio, { status: 200, headers: h });
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/** Text to speech, through the R2 cache. Returns an ArrayBuffer of MP3. */
async function speak(env, ctx, app, voice, text, { cache = true } = {}) {
  const model = cfg(env, 'TTS_MODEL');
  const key = `${app}/${voice}/${model}/${await sha256(text)}.mp3`;
  if (cache && env.VOICE_CACHE) {
    const hit = await env.VOICE_CACHE.get(key);
    if (hit) return hit.arrayBuffer();
  }
  if (!env.ELEVENLABS_API_KEY) throw httpError(500, 'ELEVENLABS_API_KEY missing');
  const res = await fetch(`${cfg(env, 'ELEVENLABS_URL')}/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: model }),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw httpError(502, `ElevenLabs ${res.status}: ${detail}`);
  }
  const audio = await res.arrayBuffer();
  if (cache && env.VOICE_CACHE) {
    const put = env.VOICE_CACHE.put(key, audio, {
      httpMetadata: { contentType: 'audio/mpeg' },
      customMetadata: { text: text.slice(0, 500) },
    });
    ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  }
  return audio;
}

/** Asks Claude for a line. Falls back to the bank if the reply is unusable. */
async function writeLine(env, kind, input) {
  if (!env.ANTHROPIC_API_KEY) throw httpError(500, 'ANTHROPIC_API_KEY missing');
  const req = buildRequest(kind, input, { model: cfg(env, 'CLAUDE_MODEL') });
  const res = await fetch(`${cfg(env, 'ANTHROPIC_URL')}/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify(req),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw httpError(502, `Claude ${res.status}: ${detail}`);
  }
  const data = await res.json();
  const raw = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join(' ');
  return cleanLine(raw, kind) || pickLine(LINES[kind] ? kind : 'jab', [], Math.random, Number(input.tripsBefore) || 0).text;
}

/** A soft daily cap on live lines, counted in R2 (approximate under concurrency). */
async function underDailyLimit(env, ctx) {
  const limit = Number(cfg(env, 'DAILY_LIVE_LIMIT'));
  if (!env.VOICE_CACHE || !(limit > 0)) return true;
  const key = `_meta/live-count-${new Date().toISOString().slice(0, 10)}`;
  const obj = await env.VOICE_CACHE.get(key);
  const n = obj ? Number(await obj.text()) || 0 : 0;
  if (n >= limit) return false;
  const put = env.VOICE_CACHE.put(key, String(n + 1));
  ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  return true;
}

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
