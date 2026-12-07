# apps-backend

The server behind five small web apps: [The Driver](https://github.com/paokarlsson/the-driver), [svengelska](https://github.com/paokarlsson/svengelska), [italiano](https://github.com/paokarlsson/italiano), [cantabile](https://github.com/paokarlsson/cantabile) and [Bromsfri körning](https://github.com/paokarlsson/ecodriving). It is one Cloudflare Worker that holds the API keys, so none of the apps carries a key or asks anyone for one.

- **The Driver:** writes the Countess's lines with Claude, speaks them with ElevenLabs and caches the audio in R2 (`/bank`, `/live`), and fetches speed limits from OpenStreetMap, cached per map tile (`/limits`).
- **Bromsfri körning:** address search and car routes from OpenRouteService with the Worker's key (`/ors`), and drive logs that a user sends on purpose, for calibrating the app, which that user can list and delete (`/logs`).
- **svengelska and italiano:** pass-through routes to Claude, ElevenLabs and Gemini, each app with its own ceilings and daily budget, a shared speech cache, and uploads of clips and covers, and texts and books readers publish for each other (`/claude/<app>`, `/tts/<app>`, `/gemini/<app>`, `/files/<app>`). What readers publish waits for the owner's review (`/admin/<app>`).
- **cantabile:** the songs' own mp3 files from R2, one song at a time, with seeking (`/music/<app>`).

The Worker is still deployed under its old name, **`the-driver-voice`** (`name` in `wrangler.toml`). Its address, its secrets, its R2 bucket and its rate limits all belong to that name, so keeping it means the apps and Cloudflare need no change. Deploying from this repo replaces the whole Worker: everything it serves has to be here.

It used to live in the `worker/` folder of the-driver; it moved here so that the sibling apps' server does not grow inside The Driver.

---

## Contents

1. [Setup (Cloudflare, step by step)](#setup-cloudflare-step-by-step)
2. [Pointing the apps at it](#pointing-the-apps-at-it)
3. [Lending the keys to svengelska and italiano](#lending-the-keys-to-svengelska-and-italiano)
4. [Review and reports](#review-and-reports)
5. [Music for cantabile](#music-for-cantabile)
6. [Routes and address search for Bromsfri](#routes-and-address-search-for-bromsfri)
7. [Drive logs from Bromsfri](#drive-logs-from-bromsfri)
8. [Trying the prompt](#trying-the-prompt)
9. [Costs and limits](#costs-and-limits)
10. [Troubleshooting](#troubleshooting)
11. [Development](#development)

---

## Setup (Cloudflare, step by step)

You need about 20 minutes. All commands are run from the root of this repo. If the Worker is already deployed (it is), you only need step 3 and step 7 to deploy a change.

### 0. What you need

| Thing | Where | Cost |
|---|---|---|
| Cloudflare account | [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) | Free plan is enough |
| Node.js 20 or newer | [nodejs.org](https://nodejs.org) | Free |
| Anthropic API key | [console.anthropic.com](https://console.anthropic.com) → API keys | Pay per use (small) |
| ElevenLabs API key | [elevenlabs.io](https://elevenlabs.io) → Developers → API keys | Pay per character |

### 1. Create her voice in ElevenLabs

1. In ElevenLabs, open **Voices → Voice Design** (or browse the **Voice Library**).
2. Describe her. For example:
   > *An elderly Swedish aristocratic woman in her eighties speaking English with a refined, old-fashioned British boarding-school accent and a faint Swedish lilt. Haughty, dry, theatrical, unimpressed. Slow, precise delivery with dramatic pauses.*
3. Generate a few previews and save the one you like.
4. Open the saved voice and copy its **Voice ID** (a string like `21m00Tcm4TlvDq8ikWAM`).

Lines use Eleven v4 delivery tags such as `[sighs]` and `[scoffs]`, so pick a voice that performs them well.

### 2. Create the API keys

- **Anthropic:**
  - Console → **API keys** → *Create key*. Copy it (starts with `sk-ant-`).
  - Under **Limits**, set a monthly spend limit (for example $5).
- **ElevenLabs:**
  - **Developers → API keys** → *Create*. Copy it.
  - If you can choose permissions, *Text to Speech* access is all the Worker needs.
  - Set a credit limit on the key if your plan offers one.

Never commit these keys or put them in the app. They only go into Cloudflare as secrets (step 6).

### 3. Install and log in to Cloudflare

```sh
npm install
npx wrangler login        # opens the browser; approve access
```

### 4. Create the R2 bucket (audio cache)

R2 has to be enabled once per account: in the Cloudflare dashboard, open **R2 Object Storage** and click *Get started*. The free tier is 10 GB with no egress fees; Cloudflare may ask for a card even for the free tier. Then:

```sh
npx wrangler r2 bucket create the-driver-voice-cache
```

### 5. Edit `wrangler.toml`

Change two lines under `[vars]`:

```toml
ALLOWED_ORIGINS = "https://paokarlsson.github.io"   # where the app is served from
VOICE_ID = "PASTE_YOUR_VOICE_ID_HERE"                # from step 1
```

Everything else can stay as it is:

- **`CLAUDE_MODEL`**: Claude Haiku, which is fast and cheap.
- **`TTS_MODEL`**: Eleven v4. Use `eleven_v4_turbo` for less delay.
- **`DAILY_LIVE_LIMIT`**: a soft daily cap on Claude-written lines.
- **Rate limits:** each IP may make at most 6 live, 40 ready-made and 30 map-tile requests per minute.

### 6. Add the secrets

```sh
npx wrangler secret put ANTHROPIC_API_KEY     # paste the sk-ant-... key, Enter
npx wrangler secret put ELEVENLABS_API_KEY    # paste the ElevenLabs key, Enter
```

### 7. Deploy

```sh
npx wrangler deploy
```

It prints the Worker's address, something like `https://the-driver-voice.<your-subdomain>.workers.dev`.

### 8. Check it

```sh
URL=https://the-driver-voice.<your-subdomain>.workers.dev
ORIGIN=https://paokarlsson.github.io

# Configuration: every value should be true
curl -s -H "Origin: $ORIGIN" $URL/health

# A ready-made line (the first call generates it, the next ones come from R2)
curl -s -D - -o bank.mp3 -X POST -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -d '{"kind":"hardBrake"}' $URL/bank | grep -i x-line

# Speed limits for one map tile (central Stockholm); the second call says X-Source: cache
curl -s -D - -H "Origin: $ORIGIN" "$URL/limits?tile=5933_903" | head -c 600

# A line written by Claude
curl -s -D - -o live.mp3 -X POST -H "Origin: $ORIGIN" -H "Content-Type: application/json" \
  -d '{"kind":"verdict","driverName":"Pär","tripsBefore":3,"trip":{"movingMin":24,"distanceKm":19,"maxKmh":96,"counts":{"hardBrake":3,"hardAccel":1,"hardCorner":2},"styleChanges":["wilder","calmer"]}}' \
  $URL/live | grep -i x-line
```

The `X-Line` header holds the spoken text (URL-encoded). Open `bank.mp3` and `live.mp3` to hear her.

---

## Pointing the apps at it

- **The Driver:** `VOICE_URL` in `js/config.js` of the-driver. To try another Worker without committing, open the app once with `?voice=https://...`.
- **svengelska:** `BACKEND_URL` in `src/app/services/backend.ts`.
- **italiano:** `BACKEND_URL` in `src/app/core/backend.ts`.

An empty address turns the server off in that app.

### Using the same Worker for more apps

- **One Worker and bucket for several apps:** each app sends its own `app` name (for example `bromsfri`), and audio is stored under `<app>/<voice>/<model>/` so it never mixes.
- **Different voices per app:** add an app → voice map in `wrangler.toml`, for example `VOICES = "{\"bromsfri\": \"another-voice-id\"}"`.
- **Allowing another site:** add its address to `ALLOWED_ORIGINS`, comma-separated.

## Lending the keys to svengelska and italiano

The two sibling apps keep their own prompts and build their requests exactly as they would for Anthropic, ElevenLabs and Google. They send them to this Worker instead, and it adds the key and forwards them (`src/proxy.js`):

| Route | Goes to | Notes |
|---|---|---|
| `POST /claude/<app>/v1/messages` | Anthropic | Streamed answers pass straight through. |
| `GET /tts/<app>/v1/voices`, `/v1/models` | ElevenLabs | So the app can pick voices. The account's usage is not exposed. |
| `POST /tts/<app>/v1/text-to-speech/<voice>` | ElevenLabs | Cached in R2: the same words in the same voice are read once, for everybody. |
| `POST /gemini/<app>/v1beta/models/<model>:generateContent` | Google | italiano's book covers. |
| `PUT /tts/<app>/v1/clips/<voice>?model_id=&output_format=` | R2 | A clip the app already has (text in `X-Clip-Text`, URI-encoded) goes into the speech cache under the key a reading would get, so the next request for it is a free hit. Never replaces a clip that is there. |
| `PUT` / `GET /files/<app>/<kind>/<id>` | R2 | The app's own files; only kinds listed in `apps.js` (italiano: `covers`). PNG, JPEG or WebP, checked against the bytes. Written once: a PUT to an id that exists keeps the old file and answers `{stored: false}`. |
| `PUT` / `GET /files/<app>/<shared>/<id>`, `GET /files/<app>/<shared>` | R2 | Texts and books any reader publishes for everyone (italiano: `texts`, `books`, see `shared` in `apps.js`). JSON, checked for the shape the app reads, with a level 1–7. Written once, like covers; the answer says `{stored, status}`, where status is `pending` or `published`. The list gives `{items: [{id, level, title, createdAt}], removed: [id]}`, oldest first, from each object's metadata; `removed` names what the owner has taken down, so the app can delete its copies. With `review: true` in `apps.js` (italiano has it), new ones are stored as `pending` and neither listed nor served until approved; see [Review and reports](#review-and-reports). |
| `POST /files/<app>/report/<shared>/<id>` | R2 | A reader reports something published, with `{"reason": "…"}` (kept, cut to 500 characters). See [Review and reports](#review-and-reports). |

This is a different kind of route from `/bank` and `/live`. There the prompt is written in the Worker, so the worst a stranger can get is one of her lines. Here the Worker forwards whatever a browser on an allowed origin sends, and `curl` can pretend to be that browser. What limits the damage is in `src/apps.js`:

- **Only listed apps**, each with the models it actually uses and the largest answer it asks for. Tools, fast mode and other fields that cost extra are refused.
- **A daily budget per app, in dollars:** $2 for svengelska and $4 for italiano. Claude is counted from the token usage in each answer, speech per character, images at a flat rate. When it is used up the app gets 429 until midnight UTC and says so on screen.
- **A share per visitor:** with `dailyUsdPerIp` (italiano: $1.50), each visitor may spend at most that much of the app's budget a day, so one reader or one script cannot close the app for everybody. The answer is the same 429 `budget_error`, with a message that says it is the visitor's share. The IP is never stored: the spend is booked under a hash of the date, the secret `IP_SALT` and the IP, which changes every day.
- **Per-IP rate limits:** 20 Claude or image requests and 120 new speech clips a minute, and 300 uploads a minute.
- **Uploads** are mp3 up to 4 MB or images up to 6 MB, and at most 300 MB per app per day. A speech request may carry only `text`, `model_id` and `language_code`, so a cached or uploaded clip always fits the request that finds it.

To turn it on:

1. Gemini needs one more secret, and only if italiano should draw covers: `npx wrangler secret put GEMINI_API_KEY`. The per-visitor share needs `npx wrangler secret put IP_SALT` (any long random string, for example from `openssl rand -hex 32`); without it the hash is still made, but anyone with the date could test an IP against it.
2. `npx wrangler deploy`.
3. `curl -s -H "Origin: $ORIGIN" $URL/health` now also shows `geminiKey`, `proxyRateLimit`, and under `apps` what each app has spent and uploaded today.

To change a budget or the allowed models, edit `src/apps.js` and deploy. The apps have no keys of their own any more: everything goes through the Worker.

---

## Review and reports

Anyone can publish a text or a book in italiano without logging in, so what is published waits for the owner (`review: true` in `apps.js`), readers can report what they see, and the owner can take it down again (`src/moderation.js`).

| Route | Who | What |
|---|---|---|
| `GET /admin/<app>/<kind>[?status=pending\|published\|removed]` | owner | Everything of a kind, with status, level, title, date and how many reports. |
| `GET /admin/<app>/<kind>/<id>` | owner | One item, whatever its status (`X-Status` says which). |
| `POST /admin/<app>/<kind>/<id>/approve` | owner | Pending → published: listed and served to everybody. |
| `POST /admin/<app>/<kind>/<id>/remove` | owner | Taken down for good. A text or book stays as an empty object with status `removed`, so its id can never be published again, and the public list names it under `removed`. A book's cover goes with it. A cover alone (`covers`) is deleted, so that the app draws a new one. |
| `POST /files/<app>/report/<kind>/<id>` | readers | A report on something published. At most 5 a minute per IP (`REPORT_LIMIT`). The reason is kept, the IP is not. With `autoHideReports` (italiano: 3), an item with that many reports goes back to pending until the owner has looked at it. |

The admin routes want `Authorization: Bearer <ADMIN_TOKEN>` and answer 404 without it. Set it once:

```sh
openssl rand -hex 32                      # copy the output
npx wrangler secret put ADMIN_TOKEN       # paste it
```

Then review from a terminal with `scripts/review.mjs`:

```sh
export WORKER_URL=https://the-driver-voice.<your-subdomain>.workers.dev
export ADMIN_TOKEN=…                      # the same value

node scripts/review.mjs                   # what waits: texts and books
node scripts/review.mjs show texts <id>   # read it
node scripts/review.mjs approve texts <id>
node scripts/review.mjs remove books <id>
node scripts/review.mjs list texts all    # pending, published, removed or all
```

`/health` shows `adminToken: true` once the secret is set.

## Music for cantabile

Cantabile plays the songs' own mp3 files instead of Spotify (`src/music.js`):

```
GET  /music/<app>/<song-id>-<hash8>.mp3     the song; Range requests give 206
HEAD /music/<app>/<song-id>-<hash8>.mp3     its size
```

- **Only listed apps** (`MUSIC_APPS` in `apps.js`, now `cantabile`).
- **Read only.** The files are uploaded by the owner with Wrangler from cantabile's rig (`python3 bibliotek.py ladda-upp`), never through the Worker. They land under `cantabile/music/` in the same bucket.
- **Named by content.** `<hash8>` is the start of the file's SHA-256, so a song that is made again gets a new name, and every answer can be cached for a year (`immutable`).
- **Seeking.** One byte range per request (`bytes=a-b`, `bytes=a-`, `bytes=-n`) gives `206` with `Content-Range`; a range past the end gives `416`. Without this, seeking breaks and Safari on iPhone often will not play at all.
- **No Origin needed.** A plain `<audio src>` sends none, so this route is open to requests without one, at most 120 a minute per IP (`MUSIC_LIMIT`). A request from another site (an `Origin` not in `ALLOWED_ORIGINS`) gets 403. Anybody can still download a song with `curl`; these are the owner's own recordings.
- **Cost:** R2 has no egress fees. Fifty songs of 3–5 MB take about 250 MB of the free 10 GB.

To upload by hand:

```sh
npx wrangler r2 object put the-driver-voice-cache/cantabile/music/casa-0a1b2c3d.mp3 \
  --file casa.mp3 --content-type audio/mpeg --remote
curl -sI https://the-driver-voice.<your-subdomain>.workers.dev/music/cantabile/casa-0a1b2c3d.mp3
```

`/health` shows how many songs each app has under `music`.

## Routes and address search for Bromsfri

Bromsfri körning gets its car routes (with altitude) and its address search from OpenRouteService, run by HeiGIT. The key is here, so nobody using the app needs one of their own. The app builds the request as it would for `api.heigit.org` and sends it to the Worker without a key (`src/ors.js`):

| Route | Goes to |
|---|---|
| `POST /ors/<app>/openrouteservice/v2/directions/driving-car/geojson` | a car route between two points |
| `GET /ors/<app>/pelias/v1/search?text=…` | address search |
| `GET /ors/<app>/pelias/v1/autocomplete?text=…` | address search while the user types |

- **Only these three paths.** A route request may only carry `coordinates` (exactly two points), `elevation`, `instructions`, `units`, `bearings`, `preference` and `language`. A search may only carry `text`, `boundary.country`, `size` (at most 20), `focus.point.lat`, `focus.point.lon`, `layers` and `lang`. Anything else gets 400 and is not forwarded.
- **Only listed apps** (`ORS_APPS` in `src/apps.js`, now just `bromsfri`).
- **Nothing is stored.** The search text and the coordinates pass through to HeiGIT, and the answer comes straight back.
- **The quota is HeiGIT's:** the key's daily and per-minute quotas (see [account.heigit.org](https://account.heigit.org)) are shared by everybody who uses the app. When they run out, HeiGIT answers 429, and the Worker passes that on unchanged. It costs nothing, so there is no budget to track here. To keep one phone or one script from using up the whole quota, each IP may make 60 requests a minute (`ORS_LIMIT`). Searching while typing makes about one request a second.

To turn it on:

1. Create a free key at [account.heigit.org](https://account.heigit.org).
2. `npx wrangler secret put ORS_API_KEY` and paste the key.
3. `npx wrangler deploy`.
4. `curl -s -H "Origin: $ORIGIN" $URL/health` shows `"orsKey": true` and `"orsRateLimit": true`.
5. Try a search: `curl -s -H "Origin: $ORIGIN" "$URL/ors/bromsfri/pelias/v1/search?text=Kungsgatan&boundary.country=SE&size=1"`.

---

## Drive logs from Bromsfri

Bromsfri körning has two buttons under each drive log, *Skicka med GPS* and *Skicka utan GPS*. Nothing is sent without one of them being pressed, and the logs are only for calibrating the app (`src/logs.js`).

| Route | What it does |
|---|---|
| `PUT /logs/<app>/<anonId>/<logId>?gps=1\|0` | Stores one log, JSON or gzipped JSON, in R2 as `logs/<app>/<anonId>/<logId>.<gps\|nogps>.json[.gz]`. Sending the same log and variant again replaces it. |
| `GET /logs/<app>/<anonId>` | Lists what is stored for the ID (the app's *Hämta en kopia av det jag delat*). |
| `DELETE /logs/<app>/<anonId>` | Removes all of it (the app's *Ta bort allt jag har delat*). |

- **The key:** every request carries `X-Delete-Key`, a random secret the phone makes for each anonymous ID. The first log for an ID stores a SHA-256 hash of it, and after that only the same key may add to, list or delete that ID's logs. The key itself is never stored.
- **Without GPS** the app has already removed coordinates, heading, destination, road names, the compass and the map data before sending. Speed, altitude, sensors and OBD remain.
- **Limits** (`LOG_APPS` in `src/apps.js`): 40 MB per log, 1 GB per app per day, and 10 requests a minute per IP (`LOG_LIMIT`). An hour's log with all raw data is a few MB gzipped. The R2 free tier is 10 GB in all, shared with the speech cache.
- **Only listed apps** can send logs; anything else gets 404.
- **Getting the logs:** in the Cloudflare dashboard (R2 → the bucket → `logs/`), or `npx wrangler r2 object get the-driver-voice-cache/logs/bromsfri/<anonId>/<file> --remote --file <file>`. A `.gz` file is unpacked with `gunzip`.
- **How long they are kept:** until the user deletes them, unless the bucket has a lifecycle rule. To delete them automatically after, for example, a year: `npx wrangler r2 bucket lifecycle add the-driver-voice-cache logs-expiry logs/ --expire-days 365`.

`/health` shows `logRateLimit` and, under `logs`, how many MB each app has sent today.

---

## Trying the prompt

Hear what she says before anyone drives. The script generates realistic driving situations and runs them through the same prompt code as the Worker:

```sh
ANTHROPIC_API_KEY=sk-ant-... npm run try-prompts            # 12 lines as text
ANTHROPIC_API_KEY=sk-ant-... npm run try-prompts -- 30      # 30 lines

# Also speak them and save MP3s in out/
ANTHROPIC_API_KEY=... ELEVENLABS_API_KEY=... VOICE_ID=... npm run try-prompts -- 8 --speak
```

Tune `SYSTEM_PROMPT`, `WORLD`, `BACKSTORY` and `KINDS` in `src/countess.js` until she sounds right, then `npx wrangler deploy` again.

---

## Costs and limits

- **ElevenLabs:**
  - Eleven v4 costs about $0.08 per 1,000 characters through the API, and a line is about 100 characters.
  - Ready-made lines are generated once each and then served from R2 for free. All of them together cost well under $1.
  - A typical drive has a greeting, a couple of style remarks, a few jabs and a verdict: roughly 6–10 live lines, so around 5–10 cents.
- **Claude:** Haiku is a small fraction of the ElevenLabs cost per line.
- **Cloudflare:** Workers (100,000 requests a day) and R2 (10 GB) are free at this scale.
- **Overpass (speed limits):** free public servers run by volunteers. Because tiles are cached for 30 days in R2, a whole office driving the same roads costs Overpass only a handful of requests.

**Protection against a runaway bill**

- **Origin check:** the Worker only answers browsers on `ALLOWED_ORIGINS`.
- **Rate limit:** each IP gets at most 6 live lines a minute.
- **`DAILY_LIVE_LIMIT`:** caps Claude-written lines per day across everybody (default 300).
- **Daily budgets for the sibling apps:** svengelska and italiano each have a dollar budget per day, and italiano a share per visitor; see [Lending the keys](#lending-the-keys-to-svengelska-and-italiano).
- **Spend limits:** set them in the Anthropic, ElevenLabs and Google consoles as a final backstop. With the sibling apps on the same keys, this matters more than before.

---

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `/health` shows `"anthropicKey": false` or `"elevenlabsKey": false` | The secret is missing. Run `npx wrangler secret put …` again, then `npx wrangler deploy`. |
| `"originAllowed": false`, or 403 in the browser console | The app's address is not in `ALLOWED_ORIGINS`. Use exactly the origin, e.g. `https://paokarlsson.github.io`, without a path or trailing slash. |
| 502 with `ElevenLabs 401` | Wrong ElevenLabs key, or the key lacks text-to-speech permission. |
| 502 with `ElevenLabs 404` or `voice_not_found` | Wrong `VOICE_ID`. |
| 502 with `Claude 401` / `Claude 404` | Wrong Anthropic key, or a model name your account cannot use. Check `CLAUDE_MODEL`. |
| 429 `slow down` | Per-IP rate limit; wait a minute. |
| Bromsfri says the quota is used up | HeiGIT's daily quota on `ORS_API_KEY` is spent for everybody; it resets the next day. A 500 with `ORS_API_KEY missing` means the secret is not set. |
| svengelska or italiano says the daily budget is used up | The app's budget in `src/apps.js` was reached; `/health` shows the spend under `apps`. It opens again at midnight UTC. Raise `dailyUsd` and deploy. |
| svengelska or italiano gets 400 `model not allowed` or `field not allowed here` | The app asks for something outside its entry in `src/apps.js`. Add the model or raise `maxTokens` there and deploy. |
| 429 `daily limit reached` | `DAILY_LIVE_LIMIT` was hit; she falls back to ready-made lines until tomorrow (UTC). |
| Changed the voice and still hear the old one | You will not: the voice ID is part of the cache key. Old clips stay in R2 until you delete them in the dashboard. |
| See what the Worker is doing | `npx wrangler tail` streams its logs live. |

---

## Development

```sh
npm install
npm test                      # all Worker tests (no keys needed; APIs are faked)
```

**Running the Worker locally:**

1. Create `.dev.vars`; it is git-ignored. Example:

   ```
   ANTHROPIC_API_KEY=sk-ant-...
   ELEVENLABS_API_KEY=...
   ORS_API_KEY=...
   VOICE_ID=...
   ALLOW_LOCALHOST=true
   ```

2. Run `npx wrangler dev`.
3. For The Driver, serve the-driver locally and open `http://localhost:8080/?voice=http://localhost:8787`.

The local Worker uses a local R2 and the real APIs. `ANTHROPIC_URL`, `ELEVENLABS_URL`, `GEMINI_URL`, `ORS_URL` and `OVERPASS_URL` can point it at fakes.


**Files**

| | |
|---|---|
| `src/index.js` | the Worker: CORS, rate limits, R2 cache, Claude, ElevenLabs |
| `src/countess.js` | persona, world, backstory, prompt building and output cleanup |
| `src/limits.js` | speed limits: Overpass query, `maxspeed` parsing, compact tiles, R2 cache |
| `src/proxy.js` | pass-through routes for svengelska and italiano: checks, forwarding, speech cache, daily budget |
| `src/apps.js` | which apps may use the pass-through, with their models and budgets, and which may send logs |
| `src/ors.js` | OpenRouteService routes and address search for Bromsfri, with the Worker's key |
| `src/logs.js` | drive logs a user sends on purpose: store, list and delete, guarded by the user's key |
| `src/lines.js` | ready-made lines |
| `scripts/try-prompts.mjs` | try the prompt against the real APIs |
