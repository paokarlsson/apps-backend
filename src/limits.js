// Speed limits from OpenStreetMap, fetched from Overpass by the Worker and
// cached in R2 per map tile. The phone only ever asks for a tile (about
// 1 × 1 km), never sends its exact position.

export const TILE_LAT = 0.01;   // ~1.1 km
export const TILE_LON = 0.02;   // ~1.1 km at 60° N, ~1.4 km at 50° N
export const TILE_VERSION = 1;
export const TILE_MAX_AGE_DAYS = 30;

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const DRIVABLE = 'motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link';

/** "5933_903" → tile indices, or null if malformed or absurd. */
export function parseTile(s) {
  const m = /^(-?\d{1,5})_(-?\d{1,5})$/.exec(String(s || ''));
  if (!m) return null;
  const i = Number(m[1]), j = Number(m[2]);
  if (Math.abs(i * TILE_LAT) > 85 || Math.abs(j * TILE_LON) > 180) return null;
  return { i, j, key: `${i}_${j}` };
}

export function tileBounds({ i, j }) {
  return { s: i * TILE_LAT, w: j * TILE_LON, n: (i + 1) * TILE_LAT, e: (j + 1) * TILE_LON };
}

export function overpassQuery(tile) {
  const b = tileBounds(tile);
  const bb = [b.s, b.w, b.n, b.e].map(x => x.toFixed(4)).join(',');
  return `[out:json][timeout:25];way[highway~"^(${DRIVABLE})$"](${bb});out tags geom qt;`;
}

/** OSM maxspeed tag → km/h (same rules as ecodriving). */
export function parseMaxspeed(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  const zones = {
    'se:urban': 50, 'se:rural': 70, 'se:motorway': 110, 'se:trunk': 90,
    'no:urban': 50, 'no:rural': 80, 'no:motorway': 110,
    'dk:urban': 50, 'dk:rural': 80, 'dk:motorway': 130,
    'fi:urban': 50, 'fi:rural': 80, 'fi:motorway': 120,
    'de:urban': 50, 'de:rural': 100, 'de:living_street': 7,
    'walk': 7, 'living_street': 7,
  };
  if (zones[s] != null) return zones[s];
  const z = s.match(/^[a-z]{2}:zone:?(\d+)$/);
  if (z) return parseFloat(z[1]);
  if (s.includes(';')) {
    const parts = s.split(';').map(parseMaxspeed).filter(x => x != null);
    return parts.length ? Math.min(...parts) : null;
  }
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(mph|km\/h|kmh)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === 'mph' ? Math.round(n * 1.609) : n;
}

function limitFor(tags, forward) {
  const dir = parseMaxspeed(tags[forward ? 'maxspeed:forward' : 'maxspeed:backward']);
  if (dir != null) return dir;
  for (const k of ['maxspeed', 'maxspeed:type', 'zone:maxspeed', 'source:maxspeed']) {
    const v = parseMaxspeed(tags[k]);
    if (v != null) return v;
  }
  if (tags.highway === 'living_street') return 7;
  return null;
}

/**
 * Overpass JSON → compact tile: {v, tile, ways: [{f, b, o, g}]} where f/b are
 * the limits along/against the drawing direction (null = unknown), o = 1 for
 * one-way, and g = flat [lat, lon, lat, lon, …] at 5 decimals (~1 m).
 */
export function compactTile(tile, json) {
  const ways = [];
  for (const el of json.elements || []) {
    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const t = el.tags || {};
    const g = [];
    for (const p of el.geometry) g.push(Math.round(p.lat * 1e5) / 1e5, Math.round(p.lon * 1e5) / 1e5);
    const oneway = t.oneway === 'yes' || t.oneway === '1' || t.junction === 'roundabout' || t.highway === 'motorway';
    ways.push({ f: limitFor(t, true), b: limitFor(t, false), o: oneway ? 1 : 0, g });
  }
  return { v: TILE_VERSION, tile: tile.key, at: new Date().toISOString().slice(0, 10), ways };
}

/** Asks the Overpass servers in turn until one answers. */
export async function fetchOverpass(query, { endpoints = OVERPASS_ENDPOINTS, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  let last = null;
  for (const url of endpoints) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'the-driver-voice/1.0 (https://github.com/paokarlsson/the-driver)',
        },
        body: 'data=' + encodeURIComponent(query),
        signal: ctl.signal,
      });
      if (!res.ok) { last = new Error(`Overpass ${res.status}`); continue; }
      const json = await res.json();
      if (json.remark && /runtime error|timed out/i.test(json.remark)) { last = new Error('Overpass timeout'); continue; }
      return json;
    } catch (e) {
      last = e;
    } finally { clearTimeout(timer); }
  }
  throw last || new Error('Overpass unavailable');
}

/** A tile from R2 if fresh, otherwise from Overpass (and then stored). Returns JSON text. */
export async function getTile(env, ctx, tile, { fetchImpl = fetch, endpoints } = {}) {
  const key = `limits/v${TILE_VERSION}/${tile.key}.json`;
  const cached = env.VOICE_CACHE ? await env.VOICE_CACHE.get(key) : null;
  if (cached) {
    const text = await cached.text();
    try {
      const age = (Date.now() - Date.parse(JSON.parse(text).at)) / 86400000;
      if (age < TILE_MAX_AGE_DAYS) return { text, source: 'cache' };
    } catch { /* refetch */ }
  }
  let json;
  try {
    json = await fetchOverpass(overpassQuery(tile), { fetchImpl, endpoints });
  } catch (e) {
    // Better an old tile than none
    if (cached) return { text: await cached.text(), source: 'stale' };
    throw e;
  }
  const text = JSON.stringify(compactTile(tile, json));
  if (env.VOICE_CACHE) {
    const put = env.VOICE_CACHE.put(key, text, { httpMetadata: { contentType: 'application/json' } });
    ctx?.waitUntil ? ctx.waitUntil(put) : await put;
  }
  return { text, source: 'overpass' };
}
