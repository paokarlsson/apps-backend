// The sibling apps that may use the pass-through routes (see proxy.js), and
// what each of them is allowed to ask for and to spend. An app that is not
// listed here gets a 404.
//
// The pass-through hands out the real keys' spending power to anybody who
// opens the app's page, so each entry is a ceiling, not a wish list: only the
// models the app actually uses, the largest answer it asks for, and a daily
// budget in dollars. When the budget is used up the app gets 429 until
// midnight UTC.
export const APPS = {
  svengelska: {
    models: ['claude-opus-5-5', 'claude-haiku-5-5'],
    maxTokens: 16000,
    dailyUsd: 2,
    imageModels: [],
    files: [],
    shared: {},
    review: false,
  },
  italiano: {
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    maxTokens: 32000,
    // A whole book is a plan and a page at a time on Opus, so it gets more room.
    dailyUsd: 4,
    imageModels: [
      'gemini-nano-banana-2.1',
      'gemini-3.1-flash-lite-image',
      'gemini-3-pro-image',
      'gemini-3.1-flash-image',
      'gemini-2.5-flash-image',
    ],
    // What it may store with PUT /files/italiano/<kind>/<id>: one cover per book.
    files: ['covers'],
    // Texts and books any reader may publish for everyone (JSON, largest size in bytes).
    // Written once, listed with GET /files/italiano/<kind>.
    shared: { texts: 256 * 1024, books: 2 * 1024 * 1024 },
    // True: what is published waits for review before it is listed. False: listed at once.
    // Approve or remove with scripts/review.mjs (see moderation.js). Italiano publishes what
    // Claude writes for a reader automatically, so it is listed at once; reports still hide it.
    review: false,
    // An item that this many readers report goes back to pending until it has been looked at.
    autoHideReports: 3,
    // Each visitor's share of the daily budget, in dollars, so that one reader or one script
    // cannot use up the day for everybody. Counted per IP, hashed (see proxy.js). A whole
    // book on Sonnet is about a dollar, so this leaves room for one book and some texts.
    dailyUsdPerIp: 1.5,
  },
};

// Apps whose own songs are served from R2 by GET /music/<app>/<file>.mp3 (music.js).
// The files are uploaded with Wrangler, never through the Worker.
export const MUSIC_APPS = ['cantabile'];

// Dollars per million tokens (input, output): Anthropic's list prices.
export const CLAUDE_PRICES = {
  'claude-opus-5-5': [4, 20],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
};
// A model that is not in the table (a server-side fallback, say) is booked at this.
export const UNKNOWN_CLAUDE_PRICE = [5, 25];

// What the budget is charged for speech and images. These are estimates on the
// careful side, for the budget only; the real bill is in each provider's console.
export const TTS_USD_PER_1000_CHARS = 0.1;
export const IMAGE_USD = 0.15;

// The longest text one speech request may carry.
export const TTS_MAX_CHARS = 5000;

// Uploads: the largest single file, and how much one app may upload per day (UTC).
export const UPLOAD_MAX_BYTES = { clip: 4 * 1024 * 1024, file: 6 * 1024 * 1024 };
export const UPLOAD_DAILY_BYTES = 300 * 1024 * 1024;

// Apps that may search addresses and fetch car routes with the Worker's
// OpenRouteService key (src/ors.js, secret ORS_API_KEY).
export const ORS_APPS = ['bromsfri'];

// Apps that may send drive logs to PUT /logs/<app>/… (see logs.js), with the
// largest single log and how much the app may send in one day (UTC). The R2
// bucket's free tier is 10 GB in all, shared with the speech cache.
export const LOG_APPS = {
  bromsfri: {
    // A log with all raw sensor data is a few MB per hour once gzipped.
    maxBytes: 40 * 1024 * 1024,
    dailyBytes: 1024 * 1024 * 1024,
  },
};
