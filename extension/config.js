// Reddit Lead Finder · tunables in one place.
// Your Cloudflare account ID and API token are NOT here: enter them in Settings.
// They are kept in chrome.storage.local on your machine and only sent to api.cloudflare.com.

export const MODELS = {
  // Product analysis, keywords, post screening, rules check, translation: cheap and fast.
  FAST: '@cf/meta/llama-4-scout-17b-16e-instruct',
  // Reply drafts: better prose. If it fails, the next one in line is tried, then FAST.
  // Both need Workers Paid; on Workers Free every draft uses FAST. Calls go to the REST API directly,
  // not through AI Gateway, so AI Gateway credits don't cover them.
  WRITE: '@cf/deepseek-ai/deepseek-v4-pro-0813',
  WRITE_FALLBACK: '@cf/moonshotai/kimi-k2.6',
};

export const ARCTIC = {
  // Arctic Shift is a free Reddit archive API that one developer runs, with no uptime guarantee. Be considerate:
  // one request at a time, a pause between requests, and back off when it says so.
  // https://github.com/ArthurHeitmann/arctic_shift/blob/master/api/README.md
  BASE: 'https://arctic-shift.photon-reddit.com/api/posts/search',
  SUBREDDIT_SEARCH: 'https://arctic-shift.photon-reddit.com/api/subreddits/search',
  GAP_MS: 1500,
  RETRY_ON_429: 3,

  // A search with a keyword and a large limit is rejected as too heavy (HTTP 422, "Timeout").
  // Start at 30 and step down if the server still says it is too heavy.
  LIMIT_LADDER: [30, 15, 8],

  // Search post titles, not full text. Full-text search matches every word anywhere in the post,
  // so common words drag in unrelated posts. A title is the post's point in a few words.
  SEARCH_FIELD: 'title',

  BACKOFF_MS: 25000,        // used only when a 429 comes without an X-RateLimit-Reset header
  MAX_BACKOFF_MS: 180000,
  COOLDOWN_AFTER_HITS: 3,
  COOLDOWN_MS: 60000,

  // Ask only for the fields we use. Every name must be on Arctic Shift's field list,
  // or the whole request fails ("permalink" is not on it, so links are built from id + subreddit).
  POST_FIELDS: 'id,subreddit,author,title,selftext,score,num_comments,created_utc',
  SUB_FIELDS: 'display_name,subscribers,description,public_description',
};

// Workers AI allows 300 requests a minute per text model, and 20 for models that need Workers Paid
// (those only run when you ask for a draft). This one cap covers all model calls together.
export const RATE = { MODEL_PER_MIN: 240, JUDGE_CONCURRENCY: 6 };

// Keyword probe: a quick look at whether anyone is posting this phrase at all, used for ranking.
// It samples r/SaaS only. If your buyers aren't SaaS founders, change SAMPLE_SUBS along with DEFAULT_SUBS.
export const PROBE = {
  KEYWORDS_PER_PAIN: 5,
  MAX_KEYWORDS: 20,
  SAMPLE_SUBS: ['SaaS'],
  RECENT_DAYS: 90,
  SAMPLE_LIMIT: 10,         // a sample, not a count: it answers "is anyone saying this?"
  SAMPLE_TITLES: 2,         // real titles shown next to each keyword
};

// Optional translation of posts and drafts. The target language is set in Settings
// (empty = off).
export const TRANSLATE = { MAX_CHARS: 600 };

// Cost estimate shown before each step that uses the model.
// Neurons per call, from my own test runs: Llama 4 Scout as reported by the API, DeepSeek V4 Pro the
// median of three real draft tasks. Your Cloudflare dashboard has the real numbers.
// Workers AI includes 10,000 neurons a day; past that, Workers Paid charges $0.011 per 1,000 and
// Workers Free calls fail until 00:00 UTC.
export const COST = {
  NEURONS: { fast: 14.83, write: 322 },
  FREE_DAILY: 10000,
  USD_PER_1K: 0.011,
};

// Estimates in screening-call units (one screening call is the measured COST.NEURONS.fast), not measured:
// probeFast  reading the site: 1 site analysis (a long prompt, roughly 4 units), up to 5 keyword
//            calls and 1 audience check, about 150 neurons in all
// ruleCheck  checking a draft against up to 3,500 characters of rules, roughly 3 units
// Screening is one call per post, up to LIMITS.MAX_POSTS_TO_JUDGE.
export const CALLS = { probeFast: 10, ruleCheck: 3 };

// Default subreddits, ordered so the ones most likely to have people asking for help come first.
// Only the first LIMITS.SUBS_TO_SEARCH are searched. Change this list to fit your audience.
// Pick subreddits by what people post there, not by the name: r/indie is music, r/bootstrap is CSS.
export const DEFAULT_SUBS = [
  'SaaS', 'Entrepreneur', 'indiehackers', 'SideProject', 'ycombinator',
  'startups', 'microsaas', 'ProductManagement', 'solopreneur', 'EntrepreneurRideAlong',
  'nocode', 'Startup_Ideas', 'smallbusiness', 'growmybusiness', 'marketing',
];

export const LIMITS = {
  MAX_POSTS_TO_JUDGE: 300,
  POST_AGE_DAYS: 180,
  PAGES_PER_QUERY: 2,       // up to 2 pages (60 posts) per keyword per subreddit
  SUBS_TO_SEARCH: 8,        // only the first 8 of DEFAULT_SUBS are searched; more subreddits take longer
  MAX_PICKS: 8,             // keywords per search: each takes about 2 minutes, and a run stops after 25
};

// chrome.storage.local keys
export const KEYS = {
  STATE: 'rlf_state',         // the current run
  REPLIED: 'rlf_replied',     // posts you copied a draft for, kept across runs
  SETTINGS: 'rlf_settings',   // { accountId, apiToken, translateTo }
};
