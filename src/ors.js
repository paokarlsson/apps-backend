// OpenRouteService (HeiGIT) with the Worker's key, for Bromsfri körning:
// car routes with altitude, and address search. The app builds its request
// as it would for api.heigit.org and sends it here without a key:
//
//   POST /ors/<app>/openrouteservice/v2/directions/driving-car/geojson
//   GET  /ors/<app>/pelias/v1/search?text=…
//   GET  /ors/<app>/pelias/v1/autocomplete?text=…
//
// Only these three paths are forwarded, a route only between two points, and
// a search only with the parameters the app uses. Answers and HeiGIT's own
// errors pass through unchanged. HeiGIT's daily quota on the key is the
// ceiling (it costs nothing); ORS_LIMIT per IP keeps one phone, or one
// script, from using it all up.
import { ORS_APPS } from './apps.js';

const ROUTE = /^\/ors\/([a-z0-9][a-z0-9-]{0,39})(\/.*)$/;
const DIRECTIONS = '/openrouteservice/v2/directions/driving-car/geojson';
const SEARCH = ['/pelias/v1/search', '/pelias/v1/autocomplete'];

// What a route request may carry. Alternative routes, waypoints, avoid areas
// and the like are refused: the app does not use them, and some count extra.
const ROUTE_FIELDS = new Set(['coordinates', 'elevation', 'instructions', 'units', 'bearings', 'preference', 'language']);
const SEARCH_PARAMS = new Set(['text', 'boundary.country', 'size', 'focus.point.lat', 'focus.point.lon', 'layers', 'lang']);

/** {app, rest} when the path is an ORS route, else null. */
export function orsRoute(pathname) {
  const m = ROUTE.exec(pathname);
  return m && { app: m[1], rest: m[2] };
}

export async function ors(route, request, url, env, cors) {
  const fail = (status, message) => new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
  if (!ORS_APPS.includes(route.app)) return fail(404, 'unknown app');
  const isRoute = route.rest === DIRECTIONS;
  const isSearch = SEARCH.includes(route.rest);
  if (!(isRoute && request.method === 'POST') && !(isSearch && request.method === 'GET')) return fail(404, 'not found');
  if (!env.ORS_API_KEY) return fail(500, 'ORS_API_KEY missing');

  let init;
  let query = '';
  if (isRoute) {
    if (Number(request.headers.get('Content-Length') || 0) > 4096) return fail(413, 'request too large');
    const text = await request.text();
    if (text.length > 4096) return fail(413, 'request too large');
    let body;
    try { body = JSON.parse(text); } catch { body = null; }
    const problem = routeProblem(body);
    if (problem) return fail(400, problem);
    init = {
      method: 'POST',
      headers: { Authorization: env.ORS_API_KEY, 'Content-Type': 'application/json', Accept: 'application/geo+json, application/json' },
      body: text,
    };
  } else {
    const problem = searchProblem(url.searchParams);
    if (problem) return fail(400, problem);
    query = url.search;
    init = { headers: { Authorization: env.ORS_API_KEY, Accept: 'application/json' } };
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (env.ORS_LIMIT && !(await env.ORS_LIMIT.limit({ key: ip })).success) return fail(429, 'slow down');

  const base = env.ORS_URL || 'https://api.heigit.org';
  let res;
  try {
    res = await fetch(base + route.rest + query, init);
  } catch {
    return fail(502, 'OpenRouteService could not be reached');
  }
  const headers = { 'Cache-Control': 'no-store', ...cors };
  const type = res.headers.get('content-type');
  if (type) headers['Content-Type'] = type;
  return new Response(res.body, { status: res.status, headers });
}

/** Why a route request is refused, or null. */
export function routeProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'bad json';
  for (const key of Object.keys(body)) if (!ROUTE_FIELDS.has(key)) return `field not allowed here: ${key}`;
  const c = body.coordinates;
  const point = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
  if (!Array.isArray(c) || c.length !== 2 || !c.every(point)) return 'coordinates must be two [lon, lat] points';
  return null;
}

/** Why a search is refused, or null. */
export function searchProblem(params) {
  for (const key of params.keys()) if (!SEARCH_PARAMS.has(key)) return `parameter not allowed here: ${key}`;
  const text = params.get('text') || '';
  if (!text.trim() || text.length > 200) return 'text must be 1 to 200 characters';
  const size = params.get('size');
  if (size != null && !(Number(size) >= 1 && Number(size) <= 20)) return 'size must be 1 to 20';
  return null;
}
