// Pass-through routes for the sibling apps (svengelska, italiano). The app
// builds its request exactly as it would for the real API and sends it here
// instead. The Worker checks it against the app's ceilings (apps.js), adds the
// key, forwards it, and books what it cost against the app's daily budget.
//
//   POST /claude/<app>/v1/messages                              Anthropic
//   GET  /tts/<app>/v1/voices  and  /v1/models                  ElevenLabs
//   POST /tts/<app>/v1/text-to-speech/<voice>                   ElevenLabs, cached in R2 (an older model's clip will do)
//   PUT  /tts/<app>/v1/clips/<voice>?model_id=&output_format=   a clip read elsewhere, into that cache
//   POST /gemini/<app>/v1beta/models/<model>:generateContent    Google
//   PUT  /files/<app>/<kind>/<id>   and   GET the same           the app's own files (covers) in R2
//   PUT  /files/<app>/<shared>/<id>, GET the same, GET /files/<app>/<shared>
//                                                               texts and books any reader publishes, JSON
//   POST /files/<app>/report/<shared>/<id>                      a reader reports one (moderation.js)
//
// Answers and errors keep each provider's own shape, so the apps' existing
// handling of them works unchanged. The prompts stay in the apps: unlike
// /live, where the Countess's prompt is written here, these routes forward
// whatever a browser on an allowed origin sends. The ceilings and the budget
// are what limit the damage.
import { report } from './moderation.js';
import { APPS, CLAUDE_PRICES, UNKNOWN_CLAUDE_PRICE, TTS_USD_PER_1000_CHARS, IMAGE_USD, TTS_MAX_CHARS, UPLOAD_MAX_BYTES, UPLOAD_DAILY_BYTES } from './apps.js';

const ROUTE = /^\/(claude|tts|gemini|files)\/([a-z0-9][a-z0-9-]{0,39})(\/.*)$/;

const UPSTREAM = {
  claude: ['ANTHROPIC_URL', 'https://api.anthropic.com'],
  tts: ['ELEVENLABS_URL', 'https://api.elevenlabs.io'],
  gemini: ['GEMINI_URL', 'https://generativelanguage.googleapis.com'],
};
const upstream = (env, service) => env[UPSTREAM[service][0]] || UPSTREAM[service][1];

// The fields a Claude request may carry. Anything else (tools, fast mode,
// containers…) could cost more than the token prices the budget is counted on.
const CLAUDE_FIELDS = new Set([
  'model', 'max_tokens', 'system', 'messages', 'output_config', 'thinking',
  'stream', 'fallbacks', 'cache_control', 'metadata', 'stop_sequences',
]);

/** {service, app, rest} when the path is a pass-through route, else null. */
export function proxyRoute(pathname) {
  const m = ROUTE.exec(pathname);
  return m && { service: m[1], app: m[2], rest: m[3] };
}

export async function proxy(route, request, url, env, ctx, cors) {
  const fail = (status, message, kind) => failure(route.service, status, message, cors, kind);
  const app = APPS[route.app];
  if (!app) return fail(404, 'unknown app');
  // Without the bucket there is nowhere to keep the budget, and no budget means no limit.
  if (!env.VOICE_CACHE) return fail(500, 'the budget store (R2) is not bound');
  const call = { route, request, url, env, ctx, cors, app, fail, ip: request.headers.get('CF-Connecting-IP') || 'local' };
  try {
    if (route.service === 'claude') return await claude(call);
    if (route.service === 'tts') return await tts(call);
    if (route.service === 'files') return await files(call);
    return await gemini(call);
  } catch (e) {
    return fail(e.status || 502, e.message || 'failed');
  }
}

// ---------- Claude ----------

async function claude({ route, request, url, env, ctx, cors, app, fail, ip }) {
  if (request.method !== 'POST' || route.rest !== '/v1/messages') return fail(404, 'not found');
  if (!env.ANTHROPIC_API_KEY) return fail(500, 'ANTHROPIC_API_KEY missing');
  const text = await readText(request, 1_000_000);
  if (text === null) return fail(413, 'request too large');
  const body = parse(text);
  if (!body) return fail(400, 'bad json');
  const problem = claudeProblem(body, app);
  if (problem) return fail(400, problem);
  const stop = await gate(env, route.app, app, env.AI_LIMIT, ip);
  if (stop) return fail(429, stop.message, stop.kind);

  const headers = {
    'x-api-key': env.ANTHROPIC_API_KEY,
    'anthropic-version': request.headers.get('anthropic-version') || '2023-06-01',
    'content-type': 'application/json',
  };
  const beta = request.headers.get('anthropic-beta');
  if (beta) headers['anthropic-beta'] = beta;
  const res = await fetch(`${upstream(env, 'claude')}/v1/messages${url.search}`, { method: 'POST', headers, body: text });

  const out = passHeaders(res, cors, ['content-type', 'request-id', 'retry-after']);
  if (!res.ok || !res.body) return new Response(res.body, { status: res.status, headers: out });

  const book = usage => charge(env, route.app, claudeCost(usage, body.model), ip);
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    const [toClient, toMeter] = res.body.tee();
    await later(ctx, streamUsage(toMeter).then(book).catch(() => undefined));
    return new Response(toClient, { status: 200, headers: out });
  }
  const answer = await res.text();
  const data = parse(answer);
  await later(ctx, book({ model: data?.model, ...(data?.usage || {}) }));
  return new Response(answer, { status: 200, headers: out });
}

/** Why the request is refused, or null when it is within the app's ceilings. */
export function claudeProblem(body, app) {
  for (const key of Object.keys(body)) {
    if (!CLAUDE_FIELDS.has(key)) return `field not allowed here: ${key}`;
  }
  if (!app.models.includes(body.model)) return `model not allowed for this app: ${String(body.model).slice(0, 60)}`;
  if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > app.maxTokens) {
    return `max_tokens must be between 1 and ${app.maxTokens}`;
  }
  const fb = body.fallbacks;
  if (fb != null && fb !== 'default') {
    if (!Array.isArray(fb) || !fb.every(f => app.models.includes(f?.model))) return 'fallbacks may only name models allowed for this app';
  }
  return null;
}

/** Reads a server-sent event stream to its end and returns the usage it reported. */
export async function streamUsage(stream) {
  const usage = {};
  const take = line => {
    if (!line.startsWith('data:')) return;
    const event = parse(line.slice(5));
    if (event?.type === 'message_start') merge({ ...event.message?.usage, model: event.message?.model });
    // The closing event carries the output tokens, and repeats the other totals.
    if (event?.type === 'message_delta') merge(event.usage);
  };
  const merge = more => {
    for (const [k, v] of Object.entries(more || {})) if (v != null) usage[k] = v;
  };
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let rest = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop();
    lines.forEach(take);
  }
  take(rest);
  return usage;
}

/** Dollars for one answer. Cache writes cost a quarter more than input, cache reads a tenth. */
export function claudeCost(usage, askedModel) {
  const [inPrice, outPrice] = CLAUDE_PRICES[usage?.model] || CLAUDE_PRICES[askedModel] || UNKNOWN_CLAUDE_PRICE;
  const n = k => Number(usage?.[k]) || 0;
  const input = n('input_tokens') + 1.25 * n('cache_creation_input_tokens') + 0.1 * n('cache_read_input_tokens');
  return (input * inPrice + n('output_tokens') * outPrice) / 1e6;
}

// ---------- ElevenLabs ----------

async function tts({ route, request, url, env, ctx, cors, app, fail, ip }) {
  if (!env.ELEVENLABS_API_KEY) return fail(500, 'ELEVENLABS_API_KEY missing');
  const base = upstream(env, 'tts');
  const key = { 'xi-api-key': env.ELEVENLABS_API_KEY };

  // The account's voices and models, so the app can offer a choice. Free to ask for.
  if (request.method === 'GET' && (route.rest === '/v1/voices' || route.rest === '/v1/models')) {
    if (env.TTS_LIMIT && !(await env.TTS_LIMIT.limit({ key: ip })).success) return fail(429, 'slow down', 'rate');
    const res = await fetch(base + route.rest, { headers: key });
    const out = passHeaders(res, cors, ['content-type']);
    if (res.ok) out['Cache-Control'] = 'private, max-age=3600';
    return new Response(res.body, { status: res.status, headers: out });
  }

  const upload = /^\/v1\/clips\/([A-Za-z0-9]{1,64})$/.exec(route.rest)?.[1];
  if (request.method === 'PUT' && upload) return putClip(upload, { route, request, url, env, cors, fail, ip });

  const voice = /^\/v1\/text-to-speech\/([A-Za-z0-9]{1,64})$/.exec(route.rest)?.[1];
  if (request.method !== 'POST' || !voice) return fail(404, 'not found');
  const format = url.searchParams.get('output_format') || 'mp3_44100_128';
  if (!/^mp3_\d+_\d+$/.test(format)) return fail(400, 'only mp3 output formats are served here');
  const text = await readText(request, 65536);
  if (text === null) return fail(413, 'request too large');
  const body = parse(text);
  if (!body || typeof body.text !== 'string' || !body.text || typeof body.model_id !== 'string') return fail(400, 'text and model_id are required');
  if (body.text.length > TTS_MAX_CHARS) return fail(400, `text is longer than ${TTS_MAX_CHARS} characters`);
  if (!/^[a-z0-9_.-]{1,64}$/.test(body.model_id)) return fail(400, 'bad model_id');
  // Only what the cache key is made of (language_code just steers the same words), so that
  // two requests that would sound different never share a clip.
  if (Object.keys(body).some(k => !TTS_FIELDS.has(k))) return fail(400, 'only text, model_id and language_code are served here');

  // The same words in the same voice are the same clip, whoever asks: read once, kept in R2.
  // A clip read with an older model of the same line is kept and served instead of reading
  // the words again; X-Clip-Model says which model the clip is.
  const cacheKey = await clipKey(route.app, voice, body.model_id, format, body.text);
  const out = { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=31536000', ...cors };
  for (const model of [body.model_id, ...(OLDER_MODELS[body.model_id] || [])]) {
    const key = model === body.model_id ? cacheKey : await clipKey(route.app, voice, model, format, body.text);
    const hit = await env.VOICE_CACHE.get(key);
    if (hit) return new Response(await hit.arrayBuffer(), { status: 200, headers: { ...out, 'X-Source': 'cache', 'X-Clip-Model': model } });
  }

  const stop = await gate(env, route.app, app, env.TTS_LIMIT, ip);
  if (stop) return fail(429, stop.message, stop.kind);
  const res = await fetch(`${base}/v1/text-to-speech/${voice}?output_format=${format}`, {
    method: 'POST',
    headers: { ...key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: text,
  });
  if (!res.ok) return new Response(res.body, { status: res.status, headers: passHeaders(res, cors, ['content-type']) });
  const audio = await res.arrayBuffer();
  if (audio.byteLength > 0) {
    await later(ctx, Promise.all([
      env.VOICE_CACHE.put(cacheKey, audio, { httpMetadata: { contentType: 'audio/mpeg' }, customMetadata: { text: body.text.slice(0, 500) } }),
      charge(env, route.app, (body.text.length / 1000) * TTS_USD_PER_1000_CHARS, ip),
    ]));
  }
  return new Response(audio, { status: 200, headers: { ...out, 'X-Source': 'elevenlabs', 'X-Clip-Model': body.model_id } });
}

/** Clips read with these older models are good enough for a newer one: they are not read again. */
const OLDER_MODELS = { eleven_v4: ['eleven_v3'] };

const TTS_FIELDS = new Set(['text', 'model_id', 'language_code']);

/** Where a clip lives in R2. A clip uploaded with putClip() lands where the same request would. */
async function clipKey(app, voice, model, format, text) {
  return `${app}/${voice}/${model}/${await sha256(`${format}\n${text}`)}.mp3`;
}

/**
 * A clip the app already has (read with its own key before the server existed) goes into the
 * cache, so the next request for those words is a free hit. The text comes URI-encoded in
 * X-Clip-Text. A clip that is already there is kept: uploads fill gaps, they never replace.
 */
async function putClip(voice, { route, request, url, env, cors, fail, ip }) {
  const model = url.searchParams.get('model_id') || '';
  const format = url.searchParams.get('output_format') || 'mp3_44100_128';
  if (!/^[a-z0-9_.-]{1,64}$/.test(model)) return fail(400, 'bad model_id');
  if (!/^mp3_\d+_\d+$/.test(format)) return fail(400, 'only mp3 output formats are served here');
  let text;
  try { text = decodeURIComponent(request.headers.get('X-Clip-Text') || ''); } catch { text = ''; }
  if (!text || text.length > TTS_MAX_CHARS) return fail(400, 'X-Clip-Text must carry the text the clip reads');

  const key = await clipKey(route.app, voice, model, format, text);
  if (await env.VOICE_CACHE.head(key)) return stored(cors, false);
  const bytes = await readUpload(request, UPLOAD_MAX_BYTES.clip, fail);
  if (bytes instanceof Response) return bytes;
  if (!isMp3(bytes)) return fail(415, 'not an mp3');
  const stop = await uploadGate(env, route.app, bytes.byteLength, ip);
  if (stop) return fail(429, stop);
  await env.VOICE_CACHE.put(key, bytes, { httpMetadata: { contentType: 'audio/mpeg' }, customMetadata: { text: text.slice(0, 500), uploaded: '1' } });
  await addUploaded(env, route.app, bytes.byteLength);
  return stored(cors, true);
}

// ---------- The app's own files ----------

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/**
 * GET or PUT /files/<app>/<kind>/<id>: a cover, or a text or book a reader publishes.
 * Everything here is shared by all readers and written once: a PUT to an id that already
 * exists keeps what is there and answers {stored: false}, so a double publish is no error
 * and nobody can overwrite somebody else's work.
 */
async function files(call) {
  const { route, request, env, cors, app, fail } = call;
  const reported = /^\/report\/([a-z]{1,20})\/([A-Za-z0-9_-]{1,80})$/.exec(route.rest);
  if (reported) return report(call, reported[1], reported[2]);
  const listing = /^\/([a-z]{1,20})$/.exec(route.rest);
  if (listing) {
    if (request.method !== 'GET' || !(listing[1] in (app.shared || {}))) return fail(404, 'not found');
    return list(call, listing[1]);
  }
  const m = /^\/([a-z]{1,20})\/([A-Za-z0-9_-]{1,80})$/.exec(route.rest);
  const kind = m?.[1];
  const shared = kind in (app.shared || {});
  if (!m || !(shared || (app.files || []).includes(kind))) return fail(404, 'not found');
  const key = `${route.app}/files/${kind}/${m[2]}`;

  if (request.method === 'GET') {
    const obj = await env.VOICE_CACHE.get(key);
    if (!obj || (shared && obj.customMetadata?.status !== 'published')) return fail(404, 'not found');
    return new Response(obj.body, { status: 200, headers: { 'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream', 'Cache-Control': 'no-cache', ...cors } });
  }
  if (request.method !== 'PUT') return fail(404, 'not found');
  if (shared) return putShared(call, kind, m[2], key);

  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim();
  if (!IMAGE_TYPES.includes(type)) return fail(415, `only ${IMAGE_TYPES.join(', ')}`);
  if (await env.VOICE_CACHE.head(key)) return stored(cors, false);
  const bytes = await readUpload(request, UPLOAD_MAX_BYTES.file, fail);
  if (bytes instanceof Response) return bytes;
  if (imageType(bytes) !== type) return fail(415, 'the bytes are not the image the Content-Type says');
  const stop = await uploadGate(env, route.app, bytes.byteLength, call.ip);
  if (stop) return fail(429, stop);
  await env.VOICE_CACHE.put(key, bytes, { httpMetadata: { contentType: type } });
  await addUploaded(env, route.app, bytes.byteLength);
  return stored(cors, true);
}

/** A text or a book, checked for the shape the app reads, stored with what the list shows. */
async function putShared({ route, request, env, cors, app, fail, ip }, kind, id, key) {
  const type = (request.headers.get('Content-Type') || '').split(';')[0].trim();
  if (type !== 'application/json') return fail(415, 'only application/json');
  const text = await readText(request, app.shared[kind]);
  if (text === null) return fail(413, 'file too large');
  const body = parse(text);
  if (!body) return fail(400, 'bad json');
  if (body.id !== id) return fail(400, 'the id in the file is not the id in the path');
  const level = kind === 'books' ? body.own?.level : body.level;
  const problem = (kind === 'books' ? bookProblem : textProblem)(body);
  if (problem) return fail(400, problem);
  const existing = await env.VOICE_CACHE.head(key);
  if (existing) return stored(cors, false, existing.customMetadata?.status);
  const bytes = new TextEncoder().encode(text);
  const stop = await uploadGate(env, route.app, bytes.byteLength, ip);
  if (stop) return fail(429, stop);
  await env.VOICE_CACHE.put(key, bytes, {
    httpMetadata: { contentType: 'application/json' },
    // What the list shows, without reading every file. R2 keeps about 2 KB of this, so the
    // title is cut short; it is URI-encoded so that accents survive any transport.
    customMetadata: {
      level: String(level),
      title: encodeURIComponent(body.title.slice(0, 120)),
      createdAt: new Date().toISOString(),
      status: app.review ? 'pending' : 'published',
    },
  });
  await addUploaded(env, route.app, bytes.byteLength);
  return stored(cors, true, app.review ? 'pending' : 'published');
}

/**
 * GET /files/<app>/<kind>: what is published, oldest first, and under `removed` the ids the
 * owner has taken down, so that the apps can delete their copies.
 */
async function list({ route, env, cors }, kind) {
  const items = [];
  const removed = [];
  const prefix = `${route.app}/files/${kind}/`;
  let cursor;
  do {
    const page = await env.VOICE_CACHE.list({ prefix, cursor, include: ['customMetadata'] });
    for (const obj of page.objects) {
      const meta = obj.customMetadata || {};
      if (meta.status === 'removed') removed.push(obj.key.slice(prefix.length));
      if (meta.status !== 'published') continue;
      let title = '';
      try { title = decodeURIComponent(meta.title || ''); } catch { /* left empty */ }
      items.push({ id: obj.key.slice(prefix.length), level: Number(meta.level) || null, title, createdAt: meta.createdAt || '' });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return new Response(JSON.stringify({ items, removed }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', ...cors } });
}

const isLevel = n => Number.isInteger(n) && n >= 1 && n <= 7;
const isText = s => typeof s === 'string' && s.length > 0;

/** Why a text cannot be published, or null. The same shape the app checks before it reads one. */
export function textProblem(t, needLevel = true) {
  if (!isText(t?.id) || !isText(t.title)) return 'id and title are required';
  if (needLevel && !isLevel(t.level)) return 'level must be 1–7';
  if (!Array.isArray(t.sentences) || !t.sentences.length || !t.sentences.every(s => typeof s?.it === 'string' && typeof s.sv === 'string')) return 'sentences must be {it, sv}';
  if (!t.lexicon || typeof t.lexicon !== 'object' || Array.isArray(t.lexicon)) return 'lexicon is required';
  if (!Array.isArray(t.question?.options) || !Number.isInteger(t.question.answer)) return 'question is required';
  return null;
}

/** Why a book cannot be published, or null. */
export function bookProblem(b) {
  if (!isText(b?.id) || !isText(b.title)) return 'id and title are required';
  if (!b.own || typeof b.own !== 'object' || !Array.isArray(b.own.plan)) return 'own.plan is required';
  if (!isLevel(b.own.level)) return 'own.level must be 1–7';
  if (!Array.isArray(b.names)) return 'names is required';
  if (!Array.isArray(b.chapters) || !b.chapters.length) return 'chapters are required';
  for (const c of b.chapters) {
    if (!Number.isInteger(c?.n) || !Array.isArray(c.pages) || !Array.isArray(c.songs)) return 'each chapter needs n, pages and songs';
    for (const page of c.pages) {
      const problem = textProblem(page, false);
      if (problem) return `a page: ${problem}`;
    }
  }
  return null;
}

/** {stored} for a write; for a shared text or book also its status, so the app can say whether it waits for review. */
const stored = (cors, written, status) => new Response(JSON.stringify(status ? { stored: written, status } : { stored: written }), { status: written ? 201 : 200, headers: { 'Content-Type': 'application/json', ...cors } });

async function readUpload(request, max, fail) {
  if (Number(request.headers.get('Content-Length') || 0) > max) return fail(413, 'file too large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > max) return fail(413, 'file too large');
  if (!bytes.byteLength) return fail(400, 'empty file');
  return bytes;
}

function isMp3(b) {
  return (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
}

function imageType(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}

const uploadKey = app => `_meta/upload/${app}/${new Date().toISOString().slice(0, 10)}`;

/** Bytes the app has uploaded today (UTC). */
export async function uploadedToday(env, app) {
  const obj = await env.VOICE_CACHE.get(uploadKey(app));
  return obj ? Number(await obj.text()) || 0 : 0;
}

async function addUploaded(env, app, n) {
  await env.VOICE_CACHE.put(uploadKey(app), String((await uploadedToday(env, app)) + n));
}

/** Why an upload must wait, or null: the per-IP rate limit, then the app's daily upload cap. */
async function uploadGate(env, app, n, ip) {
  if (env.UPLOAD_LIMIT && !(await env.UPLOAD_LIMIT.limit({ key: ip })).success) return 'slow down';
  if ((await uploadedToday(env, app)) + n > UPLOAD_DAILY_BYTES) return 'the daily upload allowance for this app is used up';
  return null;
}

// ---------- Gemini (images) ----------

async function gemini({ route, request, env, ctx, cors, app, fail, ip }) {
  const model = /^\/v1beta\/models\/([a-z0-9.-]{1,64}):generateContent$/.exec(route.rest)?.[1];
  if (request.method !== 'POST' || !model) return fail(404, 'not found');
  if (!app.imageModels.includes(model)) return fail(400, `model not allowed for this app: ${model}`);
  if (!env.GEMINI_API_KEY) return fail(500, 'GEMINI_API_KEY missing');
  const text = await readText(request, 65536);
  if (text === null) return fail(413, 'request too large');
  if (!parse(text)) return fail(400, 'bad json');
  const stop = await gate(env, route.app, app, env.AI_LIMIT, ip);
  if (stop) return fail(429, stop.message, stop.kind);

  const res = await fetch(`${upstream(env, 'gemini')}/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: text,
  });
  if (res.ok) await later(ctx, charge(env, route.app, IMAGE_USD, ip));
  return new Response(res.body, { status: res.status, headers: passHeaders(res, cors, ['content-type']) });
}

// ---------- Budget ----------

const today = () => new Date().toISOString().slice(0, 10);
const spendKey = app => `_meta/spend/${app}/${today()}`;

/**
 * Where one visitor's spend today is booked. The IP is never stored: it is hashed with the
 * date and the secret IP_SALT, so the key changes every day and cannot be turned back into
 * the address without the secret.
 */
async function ipSpendKey(env, app, ip) {
  const hash = await sha256(`${today()}\n${env.IP_SALT || ''}\n${ip}`);
  return `_meta/spend-ip/${app}/${today()}/${hash.slice(0, 20)}`;
}

async function readUsd(env, key) {
  const obj = await env.VOICE_CACHE.get(key);
  return obj ? Number(await obj.text()) || 0 : 0;
}

/** Dollars booked for the app so far today (UTC). */
export async function spentToday(env, app) {
  return readUsd(env, spendKey(app));
}

/** Dollars booked for one visitor of the app so far today (UTC). */
export async function spentTodayByIp(env, app, ip) {
  return readUsd(env, await ipSpendKey(env, app, ip));
}

/**
 * Adds to today's spend, for the app and, when the app has a share per visitor, for the
 * visitor. Approximate when several answers finish at once.
 */
async function charge(env, app, usd, ip) {
  if (!(usd > 0)) return;
  await env.VOICE_CACHE.put(spendKey(app), ((await spentToday(env, app)) + usd).toFixed(6));
  if (ip && APPS[app]?.dailyUsdPerIp > 0) {
    const key = await ipSpendKey(env, app, ip);
    await env.VOICE_CACHE.put(key, ((await readUsd(env, key)) + usd).toFixed(6));
  }
}

/**
 * Why the request must wait, or null: the per-IP rate limit, then the app's daily budget,
 * then the visitor's share of it.
 */
async function gate(env, name, app, limiter, ip) {
  if (limiter && !(await limiter.limit({ key: ip })).success) return { kind: 'rate', message: 'slow down' };
  if ((await spentToday(env, name)) >= app.dailyUsd) {
    return { kind: BUDGET, message: 'the daily budget for this app is used up; it opens again at midnight UTC' };
  }
  if (app.dailyUsdPerIp > 0 && (await spentTodayByIp(env, name, ip)) >= app.dailyUsdPerIp) {
    return { kind: BUDGET, message: 'your share of the daily budget for this app is used up; it opens again at midnight UTC' };
  }
  return null;
}

// ---------- Helpers ----------

// How a spent budget is named in an error, so an app can tell it from an
// ordinary «slow down» and say something better than «try again in a minute».
const BUDGET = 'budget_error';

/** An error in the shape the provider itself would use, so the app can show it. */
function failure(service, status, message, cors, kind) {
  const claudeTypes = { 400: 'invalid_request_error', 404: 'not_found_error', 413: 'request_too_large', 429: 'rate_limit_error' };
  const budget = kind === BUDGET;
  const body = service === 'claude' ? { type: 'error', error: { type: budget ? BUDGET : claudeTypes[status] || 'api_error', message } }
    : service === 'tts' ? { detail: { status: budget ? BUDGET : 'proxy', message } }
    : { error: { code: status, status: budget ? BUDGET : 'PROXY', message } };
  // Trying again at once would not help: these are the Worker's own answers.
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'X-Should-Retry': 'false', ...(cors || {}) } });
}

function passHeaders(res, cors, names) {
  const out = { 'Cache-Control': 'no-store', ...(cors || {}) };
  for (const name of names) {
    const value = res.headers.get(name);
    if (value) out[name] = value;
  }
  return out;
}

async function readText(request, max) {
  if (Number(request.headers.get('Content-Length') || 0) > max) return null;
  const text = await request.text();
  return text.length > max ? null : text;
}

function parse(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

/** Work that may finish after the answer has been sent. In tests, with no ctx, it is awaited. */
async function later(ctx, promise) {
  if (ctx?.waitUntil) ctx.waitUntil(promise);
  else await promise;
}
