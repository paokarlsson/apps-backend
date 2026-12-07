# Plan: music for cantabile, and readiness for a public italiano

Two things the Worker needs before italiano and cantabile are opened to more people:

1. **Music for cantabile.** Cantabile stops using Spotify and plays its own mp3 files.
   They live in R2 and are served by the Worker, one song at a time, when it is played.
2. **Review and removal for italiano.** Anyone can publish a text or a book today without
   logging in, and it is listed for everybody at once. Before a wider audience there has to be
   a way to approve, report and remove what is published.

**Status:** sections 1–3 are implemented on this branch (`src/music.js`, `src/moderation.js`,
the per-visitor share in `src/proxy.js`, `scripts/review.mjs`, tests in `test/music.test.mjs` and
`test/moderation.test.mjs`). Turnstile (section 3) is left out until scripts show up in the
spend. What is left is deploying it, with the secrets `ADMIN_TOKEN` and `IP_SALT`, and the
account checks in section 4.

The companion plans are `docs/plan-allmanheten.md` in italiano and `plan-allmanheten.md` in
cantabile. The order across the three repos is at the end.

---

## 1. Music for cantabile

### What the player needs

- **A plain `<audio>` element** plays the song. `audio.currentTime` drives the lyrics, so no
  sync offset per source is needed any more.
- **Seeking.** The browser asks for byte ranges (`Range: bytes=…`) and expects `206 Partial
  Content` with `Content-Range` and `Accept-Ranges: bytes`. Without them seeking breaks, and
  Safari on iPhone often refuses to play at all. `spelare.py` already does this locally
  (`_skicka_fil`), so the Worker has to do the same.
- **No Origin header.** A media request from `<audio src>` is not a CORS request and carries
  no `Origin`. The existing routes all answer 403 without an allowed origin, so the music route
  cannot sit behind that check (see *Access* below).

### Route

```
GET  /music/<app>/<file>.mp3      a song, with Range support
HEAD /music/<app>/<file>.mp3      size and type, for the browser's first probe
```

- `<app>` must be listed in a new `MUSIC_APPS` in `src/apps.js`, for now `['cantabile']`.
- `<file>` is `<song-id>-<hash8>`, where `hash8` is the first 8 hex digits of the file's
  SHA-256. A re-rendered song gets a new name, so the answers can be cached for ever.
- R2 key: `cantabile/music/<file>.mp3` in the existing `the-driver-voice-cache` bucket.
  Fifty songs of 3–5 MB is about 250 MB of the 10 GB free tier, which is shared with the
  speech cache and Bromsfri's logs. Move to a bucket of its own (a second `[[r2_buckets]]`
  binding, e.g. `MUSIC`) only if that tier starts to get tight.

### Implementation (`src/music.js`, new)

1. `musicRoute(pathname)` → `{ app, file }` or null, with `^/music/([a-z0-9-]{1,40})/([a-z0-9-]{1,80}-[0-9a-f]{8})\.mp3$`.
2. In `index.js`, check it **before** the CORS gate, the same way `proxyRoute` is checked.
3. Per-IP rate limit `MUSIC_LIMIT` in `wrangler.toml` (namespace id `7309`), about 120 a minute.
   One play is a handful of range requests, and seeking adds more.
4. Parse `Range`:
   - `bytes=a-b`, `bytes=a-` and `bytes=-n`, one range only;
   - anything else, or a range beyond the end, gives `416` with `Content-Range: bytes */<size>`.
5. `env.VOICE_CACHE.get(key, { range: { offset, length } })`. Use `head()` for `HEAD` and to
   learn the size.
6. Response headers:
   - `Content-Type: audio/mpeg` and `Accept-Ranges: bytes`;
   - `Content-Length`, plus `Content-Range` on 206;
   - `ETag` from the object (`obj.httpEtag`);
   - `Cache-Control: public, max-age=31536000, immutable`, because the name changes with
     the content.
7. **CORS.** Add `Access-Control-Allow-Origin` when the request has an allowed `Origin`. That
   happens if the player uses `crossorigin="anonymous"`, which it needs only for Web Audio
   (a level meter or similar). Plain playback works without it.
8. **Cloudflare's edge cache.** `caches.default.match()` / `put()` for the whole object
   (200) would save R2 reads. It is optional: R2 reads are cheap and egress is free.

### Access

- The route is public and read-only. Anybody with the address can download a song. That is
  accepted, because these are the user's own recordings (check the distributor's and the music
  tool's terms; see cantabile's plan).
- **Only hotlinking from other sites is limited:** when an `Origin` header is present and not
  allowed, answer 403. A request without `Origin` (plain `<audio>`) passes. This stops other
  pages from using the files with `crossorigin`, and does nothing against `curl`.
- **Nothing is written through the Worker.** Uploads are done by the owner from cantabile's
  rig with Wrangler (`npx wrangler r2 object put … --remote`), so there is no public PUT to
  protect.

### Tests (`test/music.test.mjs`)

- 200 for the whole file, 206 for `bytes=0-99`, `bytes=100-` and `bytes=-100`.
- 416 for a range past the end, and 404 for an unknown file or an unlisted app.
- 403 for a foreign `Origin`, 200 without `Origin`.
- `HEAD` returns the size without a body.
- 429 when `MUSIC_LIMIT` says no.

### Health and docs

- `/health`: add `musicRateLimit: !!env.MUSIC_LIMIT`, and the number and total size of the
  files under each `<app>/music/` prefix (one `list()`, cached in the same way as `appSpend`).
- README:
  - a row in the routes table;
  - a short section *Music for cantabile* on the key naming and the upload command;
  - cantabile in the list of apps at the top.

---

## 2. Review, reports and removal for italiano

The groundwork exists: `review: true` in `apps.js` stores new texts and books as `pending`,
and they are neither listed nor served. What is missing is a way to see them, approve them and
take things down again.

### Admin routes

The admin routes are protected by a secret, `npx wrangler secret put ADMIN_TOKEN`, sent as
`Authorization: Bearer …`. They are checked before the CORS gate and are not meant for a
browser.

```
GET    /admin/<app>/<kind>?status=pending            list, with title, level, createdAt, reports
GET    /admin/<app>/<kind>/<id>                      the file, whatever its status
POST   /admin/<app>/<kind>/<id>/approve              pending → published
POST   /admin/<app>/<kind>/<id>/remove               any → removed (tombstone, see below)
```

- **Compare the token in constant time** (`crypto.subtle.timingSafeEqual`), and answer 404
  rather than 401 when it is missing or wrong.
- **Removal leaves a tombstone.** The object's body is replaced by an empty one, with metadata
  `status: removed`. Because uploads are write-once, the same id can then never be published
  again. The cover of a removed book (`covers/<id>`) is deleted as well.
- **A small script** `scripts/review.mjs` drives the routes:
  - list what is pending, show one, approve or remove;
  - it runs from a terminal with the token in an environment variable;
  - this is enough until there is reason to build a page for it.

### Reports from readers

```
POST /files/<app>/report/<kind>/<id>     body: {"reason": "…"} (at most 500 characters)
```

- **Behind the usual CORS check**, with its own per-IP limit `REPORT_LIMIT` (namespace id
  `7310`), about 5 a minute.
- **Each report is stored** under `<app>/reports/<kind>/<id>/<timestamp>-<random>`. The
  reporter's IP is not stored; it is only used for the rate limit.
- **The count shows in the admin list.** With `autoHideReports: 3` in `apps.js`, an item with
  that many reports goes back to `pending` until it has been looked at.

### Removed items on readers' devices

Readers keep their own copy of what they have fetched. Add the ids that have been taken down
to the list:

```
GET /files/<app>/<kind>  →  { items: [...], removed: ["id1", "id2"] }
```

italiano then deletes its copy of those ids (see italiano's plan). Old clients ignore the
field.

### Turning it on

- Set `review: true` for italiano in `apps.js` once the admin routes are deployed. Until
  then, italiano can hide its *Publicera* button (italiano's plan, step 4).
- The README section on shared files describes the moderation flow and the report route.

### Tests

- A pending item is not listed or served; it is listed and served once approved.
- A removed item gives 404 and appears in `removed`, and a new PUT to its id gives
  `{stored: false}`.
- The admin routes give 404 without the token or with a wrong one.
- Reports are counted, `autoHideReports` moves an item back to pending, and `REPORT_LIMIT`
  is applied.

---

## 3. Cost and abuse, for a public italiano

What there is today:
- per-IP limits of 20 Claude or image requests a minute;
- a $4 daily budget shared by every italiano reader;
- origin checks, which a script gets around.

A handful of active readers, or one script, can use the day's budget for everybody.

- **A per-IP daily budget for italiano.** Book the cost per IP as well as per app. Use
  `dailyUsdPerIp` in `apps.js`, about 0.5, counted under `<app>/spend-ip/<date>/<ip-hash>`.
  Hash the IP with a daily salt so that no raw IP is stored. When it is used up, answer 429
  with the same `budget_error` kind, so italiano shows its existing message.
- **Turnstile, optional.** A Cloudflare Turnstile token on the first Claude request of a
  visit, exchanged for a short-lived signed cookie or header. This only matters if scripts show
  up in the spend.
- **The budget itself.** Raise `dailyUsd` for italiano deliberately when the audience grows.
  It is the real ceiling on the bill. Keep the spend limits in the Anthropic, ElevenLabs and
  Google consoles as the last guard.

---

## 4. Accounts and terms (no code)

- **Gemini:** italiano is used from the EU, where Google's Gemini API terms allow only the
  paid service. Check that the `GEMINI_API_KEY` belongs to a project with Cloud Billing turned
  on.
- **ElevenLabs:** the clips are kept in R2 and served to every reader. Check that the plan
  covers public or commercial use. The free tier does not.
- **Privacy policy (italiano).** It needs to say:
  - that the Worker sees IP addresses, used for rate limits and not stored;
  - what is forwarded to Anthropic, ElevenLabs and Google;
  - that published texts and books are kept until removed.

  Keep this file in step with what the policy says.

---

## 5. Domain change (if italiano and cantabile move to their own domain)

- Add the new origin to `ALLOWED_ORIGINS`. Keep `https://paokarlsson.github.io` until the old
  addresses are gone.
- Nothing else in the Worker depends on the address.

---

## Order across the three repos

| # | Repo | What | Blocks |
|---|---|---|---|
| 1 | apps-backend | `/music` route with Range, `MUSIC_LIMIT`, tests, deploy | cantabile 2 |
| 2 | cantabile | upload command, `<audio>` player, Spotify removed | — |
| 3 | italiano | fonts in the app, privacy page, AI notice | — |
| 4 | italiano | hide *Publicera* until review exists, or show «väntar på granskning» | — |
| 5 | apps-backend | admin routes, reports, `removed` in the list, then `review: true` | italiano 6 |
| 6 | italiano | report button, delete removed items, pending state | — |
| 7 | apps-backend | per-IP daily budget for italiano | before any wider launch |
| 8 | italiano | Google login to *In production* (same project and client ID) | — |
