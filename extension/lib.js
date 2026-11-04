// Reddit Lead Finder · core logic: site fetch, keywords, search, screening, drafts.
// No DOM and no chrome.* here, so it runs under `node --test` with a stubbed fetch.
import { MODELS, ARCTIC, RATE, DEFAULT_SUBS, PROBE, TRANSLATE, LIMITS } from './config.js';

// ───────── credentials (set by background.js from Settings)
let creds = { accountId: '', apiToken: '', translateTo: '' };
export function setCredentials(c = {}) {
  creds = {
    accountId: String(c.accountId || '').trim(),
    apiToken: String(c.apiToken || '').trim(),
    translateTo: String(c.translateTo || '').trim(),
  };
}

// ───────── rate limit for model calls (sliding one-minute window)
const modelCalls = [];
async function rateGate() {
  for (;;) {
    const now = Date.now();
    while (modelCalls.length && now - modelCalls[0] > 60_000) modelCalls.shift();
    if (modelCalls.length < RATE.MODEL_PER_MIN) { modelCalls.push(now); return; }
    await sleep(60_000 - (now - modelCalls[0]) + 50);
  }
}
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Every outside request goes through here. A hung request never throws on its own,
// so without a hard timeout the UI would sit on "running" forever.
export async function fetchT(url, opts = {}, ms = 30000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ac.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`Request timed out (no response in ${Math.round(ms / 1000)} s)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// ───────── stop button: background.js injects the check, long loops call bail()
let _stopCheck = () => false;
export function setStopCheck(fn) { _stopCheck = typeof fn === 'function' ? fn : (() => false); }
export class Stopped extends Error { constructor() { super('Stopped'); this.name = 'Stopped'; } }
function bail() { if (_stopCheck()) throw new Stopped(); }
// A wait that Stop can cut short.
async function pause(ms) {
  const end = Date.now() + ms;
  for (;;) { bail(); const left = end - Date.now(); if (left <= 0) return; await sleep(Math.min(500, left)); }
}

// ───────── Cloudflare Workers AI
// Two response shapes: Llama-style result.response, and OpenAI-style result.choices[].message.content.
// When the model is asked for JSON, Workers AI may return it already parsed as an object.
function extractText(result) {
  if (!result) return '';
  const r = result.response;
  if (typeof r === 'string' && r.trim()) return r;
  if (r && typeof r === 'object') { try { return JSON.stringify(r); } catch {} }
  const ch = result.choices && result.choices[0];
  if (ch && ch.message) {
    const c = ch.message.content;
    if (c && typeof c === 'object') { try { return JSON.stringify(c); } catch {} }
    // Never fall back to reasoning_content: a model that ran out of tokens while thinking would
    // hand its chain of thought back as the answer.
    return c || '';
  }
  return '';
}

export async function callModel(model, system, user, { maxTokens = 800, temperature = 0 } = {}) {
  if (!creds.accountId || !creds.apiToken) {
    throw new Error('Add your Cloudflare account ID and API token first (Settings).');
  }
  await rateGate();
  const res = await fetchT(
    `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(creds.accountId)}/ai/run/${model}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${creds.apiToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        max_tokens: maxTokens, temperature,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      }),
    }
  );
  const j = await res.json().catch(() => null);
  const name = model.split('/').pop();
  if (!j || !j.success) {
    const errs = j && Array.isArray(j.errors) ? j.errors : [];
    const msg = errs.length
      ? errs.map(e => `${e.message || 'error'}${e.code ? ` (code ${e.code})` : ''}`).join('; ').slice(0, 200)
      : `HTTP ${res.status}`;
    throw new Error(`Model call failed (${name}): ${msg}`);
  }
  const txt = extractText(j.result).trim();
  if (!txt) throw new Error(`Model returned nothing (${name})`);
  return txt;
}

// The first complete JSON value that opens with `open` ('{' or '['). Models sometimes add a
// "revised version" after the answer, so slicing from the first brace to the last one fails.
export function firstJSON(raw, open = '{') {
  const close = open === '{' ? '}' : ']';
  const s = String(raw || '');
  for (let start = s.indexOf(open); start >= 0; start = s.indexOf(open, start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let k = start; k < s.length; k++) {
      const c = s[k];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close && --depth === 0) {
        try { return JSON.parse(s.slice(start, k + 1)); } catch { break; }
      }
    }
  }
  return null;
}

export function parseArray(raw) {
  if (!raw) return null;
  const a = firstJSON(raw, '[');
  if (Array.isArray(a)) return a;
  const i = raw.indexOf('['), j = raw.lastIndexOf(']');
  if (i < 0 || j < 0) return null;
  // Some models answer with Python-style single quotes.
  try { const b = JSON.parse(raw.slice(i, j + 1).replace(/'/g, '"')); if (Array.isArray(b)) return b; } catch {}
  return null;
}

// ───────── Step 1: fetch the product site
// Guess what the user meant instead of rejecting the input: add https://, try www.,
// and try common TLDs when none was typed.
const TLD_GUESS = ['.com', '.io', '.ai', '.co', '.app', '.dev', '.net'];

// Full-width punctuation from CJK input methods ("example。com") is normalized to ASCII.
const FULLWIDTH = {
  '。': '.', '．': '.', '、': '.', '，': '.', '；': '.', '：': ':',
  '／': '/', '＼': '/', '｜': '/', '－': '-', '＿': '_', '～': '-', '＠': '@',
  '‘': '', '’': '', '“': '', '”': '', "'": '', '"': '', '`': '',
  '（': '', '）': '', '《': '', '》': '', '【': '', '】': '', '＃': '', '％': '',
  '　': '',
};
export function normalizeUrlInput(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  let changed = false;
  s = s.split('').map(ch => {
    if (Object.prototype.hasOwnProperty.call(FULLWIDTH, ch)) { changed = true; return FULLWIDTH[ch]; }
    return ch;
  }).join('');
  s = s.replace(/\s+/g, '');
  if (/\.{2,}/.test(s)) { s = s.replace(/\.{2,}/g, '.'); changed = true; }
  return { value: s, corrected: changed && s !== String(raw || '').trim() };
}

export function urlCandidates(input) {
  const s = String(input || '').trim().replace(/\s+/g, '').replace(/^\/+/, '');
  const hasProto = /^https?:\/\//i.test(s);
  const bare = s.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const slash = bare.indexOf('/');
  const hostPort = slash < 0 ? bare : bare.slice(0, slash), path = slash < 0 ? '' : bare.slice(slash);
  const [host, port = ''] = hostPort.split(/(?=:\d+$)/);
  const hasTld = /\.[a-z]{2,}$/i.test(host) && !/^www\.[^.]+$/i.test(host);
  const out = [];
  if (hasProto && /^https:/i.test(s)) out.push(s);
  if (hasTld) {
    out.push('https://' + bare);
    if (!/^www\./i.test(bare)) out.push('https://www.' + bare);
  } else {
    for (const t of TLD_GUESS) out.push('https://' + host + t + port + path);
  }
  return [...new Set(out)];
}

export async function fetchSiteText(input) {
  const { value: raw } = normalizeUrlInput(input);
  if (!raw) throw new Error("Enter your product's website first.");
  if (!/^[a-z0-9.\-/:_~%?#=&+]+$/i.test(raw.replace(/^https?:\/\//i, ''))) {
    throw new Error(`"${input}" doesn't look like a web address. Enter a domain, e.g. yourproduct.com, or a page on it.`);
  }
  const tries = urlCandidates(raw);
  let res = null, url = null, lastErr = '';
  for (const cand of tries) {
    try {
      const r = await fetchT(cand, { redirect: 'follow' }, 20000);
      if (r.ok) { res = r; url = cand; break; }
      lastErr = `HTTP ${r.status}`;
    } catch (e) {
      lastErr = e.message || String(e);
    }
  }
  if (!res) {
    throw new Error(`Couldn't open "${input}" (tried ${tries.length} ${tries.length === 1 ? 'address' : 'addresses'}; last error: ${lastErr}). Check the address, or whether the site needs a login.`);
  }
  const html = await res.text();

  // On directories, feeds and dashboards most of the homepage is the product's inventory,
  // not a description of the product. Fed the whole page, the model describes the inventory.
  // So title, meta description and the first two <h1>s are trusted; the body is a short appendix.
  const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  const strip = (s) => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const grab = (re) => { const m = html.match(re); return m ? (m[1] ?? m[2] ?? '').trim() : ''; };

  const title = decode(grab(/<title[^>]*>([\s\S]*?)<\/title>/i));
  // Match the closing quote to the opening one, so "The world's simplest…" isn't cut at the apostrophe.
  const desc = grab(/<meta[^>]+name=["']description["'][^>]+content=(?:"([^"]*)"|'([^']*)')/i)
    || grab(/<meta[^>]+content=(?:"([^"]*)"|'([^']*)')[^>]+name=["']description["']/i);
  const ogDesc = grab(/<meta[^>]+property=["']og:description["'][^>]+content=(?:"([^"]*)"|'([^']*)')/i);

  const heads = [];
  for (const m of html.matchAll(/<h1[^>]*>([\s\S]{1,300}?)<\/h1>/gi)) {
    const t = strip(m[1]);
    if (t.length > 6 && t.length < 200) heads.push(t);
    if (heads.length >= 2) break;
  }

  const body = strip(html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' '));

  const selfDesc = [
    `TITLE: ${title}`,
    desc ? `META: ${decode(desc)}` : '',
    ogDesc && ogDesc !== desc ? `OG: ${decode(ogDesc)}` : '',
    heads.length ? `TAGLINE: ${heads.join(' | ')}` : '',
  ].filter(Boolean).join('\n');

  const text = selfDesc + '\n\nPAGE TEXT (may contain sample data the product displays — NOT the product itself):\n' + body.slice(0, 900);

  if (selfDesc.replace(/\s/g, '').length < 30 && body.replace(/\s/g, '').length < 60) {
    throw new Error('No readable text on this page (it may fill in its text with JavaScript). Try a page whose text is in the HTML, such as /about.');
  }
  return { title, text, url };
}

// ───────── Step 2: product → the problem it solves → the words people use for that problem
// Keywords taken from the product's own vocabulary ("churn analytics platform") find competitors.
// Keywords taken from the problem ("users cancel after trial") find people who have it.
const PAIN_SYS = `You identify what a product SELLS — not what it DISPLAYS.

CRITICAL DISTINCTION:
Many products are directories, dashboards, feeds or marketplaces. Their homepage is FULL of items they list
(topics, listings, cards, examples). Those items are the product's INVENTORY, not the product's purpose.

Rule: TITLE / META / TAGLINE describe the PRODUCT. Everything under "PAGE TEXT" may be inventory — treat it as
untrusted for deciding what the product is. If PAGE TEXT mentions an industry that TITLE/META never mention,
that industry is inventory, NOT the product's market.

Example of the mistake to avoid:
  META says "online ordering for independent restaurants" and PAGE TEXT lists a pizza place and a sushi bar.
  WRONG: "a product for people who love pizza and sushi"
  RIGHT: "an online ordering system for independent restaurant owners"

SECOND MISTAKE TO AVOID — ambiguous audience nouns:
Words like "builders", "creators", "developers", "traders", "designers" mean different industries to different people.
"builders" = software makers to a startup crowd, but construction workers to everyone else.
So you must name the audience so plainly that no one could read it the other way,
AND you must state out loud the wrong reading, so the next step knows what to stay away from.

Every pain MUST name its audience inside the phrase. Never write a pain that starts with a bare ambiguous noun.
  BAD:  "Builders struggle to get their first customers"        <- "builders" floats free, reads as construction
  GOOD: "Software founders can't get their first paying customers"

Output exactly ONE JSON object and nothing else: no prose, no markdown fence, no second "revised" version.
{"product":"one sentence, what it does and WHO BUYS IT, under 25 words",
 "audience":"who buys it, 3-8 words, concrete and unambiguous, e.g. 'indie software founders and solo developers'",
 "not_audience":"the wrong industry someone could mistake your audience for, e.g. 'construction workers'; write 'none' if truly unambiguous",
 "pains":["3 to 5 short phrases naming the PROBLEM its BUYERS have BEFORE they find it, each naming the audience"]}`;

const KW_SYS = `You write Reddit search keywords.

You are given a PAIN that people have. Write the exact phrases those people TYPE ON REDDIT when they are stuck with it.

AUDIENCE LOCK — this rule outranks every other rule:
You are told WHO these people are and WHO THEY ARE NOT. Every phrase must be something that exact group types.
If any word in the PAIN is ambiguous across industries, the WHO line decides which industry — never the other one.
  WHO says "indie software founders", PAIN says "builders struggle to get their first customers"
  WRONG: "find clients for contractors", "construction company leads"
  RIGHT: "first paying customers", "no signups after launch"
A phrase that would be typed by the NOT group is a failure, even if it matches the pain wording.

Hard rules:
- Write the SUFFERER's words, never the product's words.
  GOOD: "users cancel after trial", "first paying customers", "no signups after launch", "invoices paid late"
  BAD:  "churn analytics platform", "customer acquisition engine", "accounts receivable automation"
- No brand names. No marketing nouns. No words a vendor would use.

LENGTH — this decides whether the search finds anything at all:
Each phrase is matched against Reddit POST TITLES, word-by-word, ALL words must appear.
So every extra word cuts the results, and filler words add nothing.
- Use 2 to 4 CONTENT words. Do not pad to a full sentence.
- Strip leading filler: write "first paying customers", not "how do i get my first paying customers".
- Avoid apostrophes entirely (write "cant", not "can't") — they break the match.
- Think: what 2-4 words would actually appear in the TITLE of a post by someone stuck on this?

Output ONLY a JSON array of ${PROBE.KEYWORDS_PER_PAIN} strings.`;

export async function analyzeProduct(site) {
  const raw = await callModel(MODELS.FAST, PAIN_SYS,
    `Product page:\n${site.text.slice(0, 2600)}`, { maxTokens: 700, temperature: 0.2 });
  const obj = firstJSON(raw, '{');
  if (!obj || !obj.product) throw new Error("Couldn't work out what this product does. Model said: " + raw.slice(0, 160));
  const pains = Array.isArray(obj.pains) ? obj.pains.filter(p => typeof p === 'string' && p.length > 3) : [];
  if (!pains.length) throw new Error("Couldn't work out which problem this product solves.");
  // The audience anchors the keyword step. Without it, an ambiguous word like "builders" gets
  // read as construction and every keyword goes to the wrong industry.
  const audience = String(obj.audience || '').trim() || String(obj.product).trim();
  const notAudience = String(obj.not_audience || '').trim().toLowerCase();
  return {
    productLine: String(obj.product).trim(),
    audience,
    notAudience: (notAudience === 'none' || notAudience === 'n/a') ? '' : notAudience,
    pains: pains.slice(0, 5),
  };
}

// ───────── audience filters: drop keywords aimed at the wrong group before probing them
// (each wasted keyword costs an Arctic Shift lookup in the sample, and more if it gets searched)
const KW_STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'who', 'are', 'not', 'you', 'your',
  'people', 'person', 'group', 'users', 'user', 'someone', 'anyone', 'other', 'others', 'none']);

// Free check: drop a keyword that contains a whole word from not_audience. Words that also appear
// in the product line, audience or pains don't count ("data analysts" must not remove "protect
// customer data" for a privacy product). It can't catch synonyms, so the model check follows.
const words = (t) => String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(w => w.replace(/s$/, ''));
export function hardAudienceFilter(list, notAudience, onTopic = '') {
  const ok = new Set(words(onTopic));
  const bad = new Set(words(notAudience).filter(w => w.length > 3 && !KW_STOP.has(w) && !KW_STOP.has(w + 's') && !ok.has(w)));
  if (!bad.size) return { kept: list, dropped: [] };
  const kept = [], dropped = [];
  for (const x of list) (words(x.kw).some(w => bad.has(w)) ? dropped : kept).push(x);
  return { kept, dropped };
}

// One model call reviews the whole list. It fails open on purpose: a few bad keywords waste
// some time, but a broken filter that drops everything would leave you with nothing to search.
async function softAudienceFilter(list, audience, notAudience, product = '', pains = []) {
  if (list.length < 2 || !audience) return { kept: list, dropped: [] };
  const numbered = list.map((x, i) => `${i + 1}. ${x.kw}`).join('\n');
  const sys = `You filter Reddit search phrases by WHO would type them.

AUDIENCE: ${audience}
${notAudience ? `NOT THIS GROUP: ${notAudience}` : ''}
${product ? `THE PRODUCT: ${product}` : ''}
${pains.length ? `PROBLEMS IT SOLVES:\n${pains.map(p => '- ' + p).join('\n')}` : ''}

Keep a phrase only if a member of AUDIENCE would plausibly type it on Reddit.
A phrase about one of the PROBLEMS above always stays, even when it names a field such as
payments, taxes or data: that field is what the product is about.
Drop it if it belongs to ${notAudience || 'a different industry'} or to any unrelated field.
Judge the INDUSTRY, not the writing quality — a clumsy phrase from the right industry stays.

Output ONLY a JSON array of the numbers to KEEP, e.g. [1,3,4]. No prose.`;
  let keepIdx = null;
  try {
    const raw = await callModel(MODELS.FAST, sys, numbered, { maxTokens: 300, temperature: 0 });
    const arr = parseArray(raw);
    if (Array.isArray(arr)) {
      const nums = arr.map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= list.length);
      if (nums.length) keepIdx = new Set(nums.map(n => n - 1));
    }
  } catch { /* a failed filter must not stop the run */ }
  if (!keepIdx) return { kept: list, dropped: [], gateFailed: true };
  // Keeping less than a third is more likely a bad filter answer than a bad keyword list.
  if (keepIdx.size < Math.ceil(list.length / 3)) return { kept: list, dropped: [], gateFailed: true };
  const kept = [], dropped = [];
  list.forEach((x, i) => (keepIdx.has(i) ? kept : dropped).push(x));
  return { kept, dropped };
}

export async function painsToKeywords(pains, ctx = {}, onProgress) {
  const audience = typeof ctx === 'string' ? ctx : (ctx.audience || '');
  const notAudience = (typeof ctx === 'object' && ctx.notAudience) || '';
  const product = (typeof ctx === 'object' && ctx.productLine) || '';
  const all = [];
  for (let i = 0; i < pains.length; i++) {
    bail();
    onProgress && onProgress({ done: i, total: pains.length, pain: pains[i] });
    try {
      const user = [
        audience ? `WHO these people are: ${audience}` : '',
        notAudience ? `WHO THEY ARE NOT: ${notAudience} — never write phrases this group would type.` : '',
        `PAIN: ${pains[i]}`,
        '',
        'Write what people with this pain type on Reddit.',
      ].filter(Boolean).join('\n');
      const raw = await callModel(MODELS.FAST, KW_SYS, user, { maxTokens: 500, temperature: 0.4 });
      for (const k of parseArray(raw) || []) {
        // Title search requires every word, so long phrases find nothing; apostrophes break matching.
        const clean = String(k).trim().toLowerCase().replace(/^["']|["']$/g, '').replace(/['’]/g, '');
        const wc = clean.split(/\s+/).length;
        if (clean.length > 4 && wc >= 2 && wc <= 5) all.push({ kw: clean, pain: pains[i] });
      }
    } catch (e) {
      if (e && e.name === 'Stopped') throw e;
      /* one failed pain shouldn't sink the rest */
    }
  }
  const seen = new Set(), uniq = [];
  for (const x of all) {
    if (seen.has(x.kw)) continue;
    seen.add(x.kw); uniq.push(x);
  }
  if (!uniq.length) throw new Error("The model didn't return any usable keywords. Try a more specific page, such as /about.");

  const h = hardAudienceFilter(uniq, notAudience, [product, audience, ...pains].join(' '));
  if (!h.kept.length) {
    throw new Error(uniq.length === 1
      ? `The audience check dropped the only keyword: it contains a word from "${notAudience}". Try a more specific page, such as /about.`
      : `The audience check dropped all ${uniq.length} keywords: each contains a word from "${notAudience}". Try a more specific page, such as /about.`);
  }
  const s = await softAudienceFilter(h.kept, audience, notAudience, product, pains);
  const dropped = [...h.dropped, ...s.dropped].map(x => x.kw);
  const out = s.kept.slice(0, PROBE.MAX_KEYWORDS);
  return { keywords: out, dropped, gateFailed: !!s.gateFailed };
}

// ───────── Step 3: Arctic Shift search
// Sort failures before retrying, because each kind needs the opposite response:
//   HTTP 422 "Timeout. Maybe slow down a bit" comes back in about two seconds and means this one
//     query is too heavy. Waiting doesn't help; a smaller limit does.
//   HTTP 429 / "too many requests" means we are going too fast. Wait for X-RateLimit-Reset.
//   5xx or any other error field means the lookup failed. That is not the same as "zero posts",
//     and must never be reported as zero.
const OVERLOAD_HINT = /timeout|timed out/i;
const HARD_RATE_HINT = /too many|rate.?limit|slow down/i;

let _rateHits = 0;      // consecutive rate-limited lookups; triggers a cooldown

// One Arctic Shift request at a time, even when a draft's rules lookup and a search overlap.
let _arcticQueue = Promise.resolve();
function arcticGet(url, ms) {
  const p = _arcticQueue.then(() => fetchT(url, {}, ms));
  _arcticQueue = p.catch(() => {});
  return p;
}

export async function arcticOne(sub, query, extra = '', ladderOverride = null) {
  if (_rateHits >= ARCTIC.COOLDOWN_AFTER_HITS) {
    _rateHits = 0;
    await pause(ARCTIC.COOLDOWN_MS);
  }
  const fields = ARCTIC.POST_FIELDS ? `&fields=${ARCTIC.POST_FIELDS}` : '';
  const ladder = ladderOverride || ARCTIC.LIMIT_LADDER;
  let rung = 0;
  let waits = 0, netErrors = 0;
  const MAX_STEPS = ladder.length + ARCTIC.RETRY_ON_429 + 2;

  for (let step = 0; step < MAX_STEPS; step++) {
    const limit = ladder[rung];
    // An empty title= parameter is rejected, so leave it out when there's no keyword.
    const q = String(query || '').trim();
    const qs = q ? `&${ARCTIC.SEARCH_FIELD}=${encodeURIComponent(q)}` : '';
    const url = `${ARCTIC.BASE}?subreddit=${encodeURIComponent(sub)}${qs}&limit=${limit}${fields}${extra}`;
    try {
      bail();
      const res = await arcticGet(url, 45000);
      const j = await res.json().catch(() => null);
      const err = (j && j.error) ? String(j.error) : '';

      // Too heavy: step down the limit right away.
      if (res.status !== 429 && OVERLOAD_HINT.test(err) && !/too many|rate.?limit/i.test(err)) {
        if (rung < ladder.length - 1) { rung++; await pause(400); continue; }
        return { posts: [], rate: false, overloaded: true, limitUsed: limit };
      }

      // Rate limited: wait as long as the server says.
      if (res.status === 429 || HARD_RATE_HINT.test(err)) {
        if (waits >= ARCTIC.RETRY_ON_429) { _rateHits++; return { posts: [], rate: true, limitUsed: limit }; }
        const hdr = Number(res.headers.get('x-ratelimit-reset'));
        const waitMs = Number.isFinite(hdr) && hdr > 0
          ? Math.min((hdr + 2) * 1000, ARCTIC.MAX_BACKOFF_MS)
          : Math.min(ARCTIC.BACKOFF_MS * (waits + 1), ARCTIC.MAX_BACKOFF_MS);
        waits++;
        await pause(waitMs);
        continue;
      }

      if (res.status >= 500 || (j && j.error) || !j || !Array.isArray(j.data)) {
        return { posts: [], rate: false, serverError: true, limitUsed: limit,
                 errText: (j && j.error) ? String(j.error).slice(0, 120) : `HTTP ${res.status}` };
      }
      _rateHits = 0;
      const posts = j.data;
      // capped tells the caller the page was full, so there may be more.
      return { posts, rate: false, limitUsed: limit, capped: posts.length >= limit };
    } catch (e) {
      if (e instanceof Stopped) throw e;
      // A timeout or network error: one more try, then report the lookup as failed.
      if (++netErrors >= 2 || step >= MAX_STEPS - 1) return { posts: [], rate: false, serverError: true, limitUsed: limit, errText: e.message };
      await pause(ARCTIC.BACKOFF_MS);
    }
  }
  return { posts: [], rate: false, serverError: true };
}

// Step 3a, the probe: one small sample per keyword, to rank keywords and show real titles.
export async function probeKeywords(keywords, onProgress) {
  const now = Date.now() / 1000;
  const subs = PROBE.SAMPLE_SUBS;
  const lim = PROBE.SAMPLE_LIMIT;
  const out = [];
  const rank = (a, b) => (a.unknown === b.unknown) ? b.score - a.score : (a.unknown ? 1 : -1);
  for (let i = 0; i < keywords.length; i++) {
    bail();
    const { kw, pain } = keywords[i];
    const seen = new Map();
    let rate = false, failed = false, anyLookup = false;
    for (const sub of subs) {
      const r = await arcticOne(sub, kw, '', [lim, Math.max(5, Math.floor(lim / 2))]);
      if (r.rate) rate = true;
      else if (r.overloaded || r.serverError) failed = true;
      else anyLookup = true;
      for (const p of r.posts) if (p && p.id && !seen.has(p.id)) seen.set(p.id, p);
      await sleep(ARCTIC.GAP_MS);
    }
    const posts = [...seen.values()];
    const recent = posts.filter(p => now - (p.created_utc || 0) < PROBE.RECENT_DAYS * 86400).length;
    const total = posts.length;
    // A 10-post sample can't support a help-request rate or average comments, so the score is
    // only "how many came back, and how many were recent". The titles do the real convincing.
    const score = recent * 2 + total;
    const titles = posts
      .sort((a, b) => (b.created_utc || 0) - (a.created_utc || 0))
      .slice(0, PROBE.SAMPLE_TITLES)
      .map(p => String(p.title || '').slice(0, 110));
    const unknown = (rate || failed) && !anyLookup && total === 0;
    out.push({ kw, pain, total, recent, score, rate, unknown, titles, sampled: true });

    const partial = [
      ...[...out].sort(rank),
      ...keywords.slice(i + 1).map(k => ({ kw: k.kw, pain: k.pain, pending: true,
                                           total: 0, recent: 0, score: -1, titles: [] })),
    ];
    onProgress && onProgress({ done: i + 1, total: keywords.length, kw, recent, unknown, partial });
  }
  return out.sort(rank);
}

// A full page means there may be more: follow the `before` cursor. A short page means we're done.
// A lookup that failed (rate limit, too heavy, server error) is reported, so it isn't read as "no posts".
async function arcticPaged(sub, kw, pages) {
  const out = [];
  let before = null, rate = false, failed = false;
  for (let p = 0; p < Math.max(1, pages); p++) {
    bail();
    const r = await arcticOne(sub, kw, before ? `&before=${before}` : '');
    if (r.rate) rate = true;
    else if (r.overloaded || r.serverError) failed = true;
    if (!r.posts || !r.posts.length) break;
    out.push(...r.posts);
    if (!r.capped) break;
    const stamps = r.posts.map(x => x.created_utc || 0).filter(Boolean);
    if (!stamps.length) break;
    const oldest = Math.min(...stamps);
    if (before !== null && oldest >= before) break;        // cursor didn't move
    before = oldest;
    await sleep(ARCTIC.GAP_MS);
  }
  return { posts: out, rate, failed };
}

export async function deepSearch(keywords, subs = DEFAULT_SUBS, onProgress) {
  const jobs = [];
  for (const sub of subs) for (const kw of keywords) jobs.push([sub, kw]);
  const seen = new Map();
  let rateHits = 0, failHits = 0;
  for (let i = 0; i < jobs.length; i++) {
    bail();
    const [sub, kw] = jobs[i];
    const { posts, rate, failed } = await arcticPaged(sub, kw, LIMITS.PAGES_PER_QUERY);
    if (rate) rateHits++;
    else if (failed) failHits++;
    const fresh = [];
    for (const p of posts) {
      if (!p || !p.id || seen.has(p.id) || !p.title || p.author === '[deleted]') continue;
      if ((Date.now() / 1000 - (p.created_utc || 0)) / 86400 > LIMITS.POST_AGE_DAYS) continue;
      const rec = {
        id: p.id, sub: p.subreddit, author: p.author, matchedKw: kw,
        title: String(p.title).slice(0, 200),
        body: String(p.selftext || '').replace(/\s+/g, ' ').slice(0, 400),
        score: p.score || 0, comments: p.num_comments || 0, created: p.created_utc || 0,
        url: `https://www.reddit.com/r/${p.subreddit}/comments/${p.id}`,
      };
      seen.set(p.id, rec);
      fresh.push(rec);
    }
    // Hand over each batch as it arrives so screening can start long before the search ends.
    onProgress && onProgress({ done: i + 1, total: jobs.length, found: seen.size, rateHits, failHits, sub, kw, fresh });
    await sleep(ARCTIC.GAP_MS);
  }
  const list = dedupeByTitle([...seen.values()])
    .sort((a, b) => replyValue(b) - replyValue(a))
    .slice(0, LIMITS.MAX_POSTS_TO_JUDGE);
  list.rateHits = rateHits;
  list.failHits = failHits;
  return list;
}

// Same title, different post id: the same person posting twice, or bots. Keep the better one.
export function dedupeByTitle(posts) {
  const byTitle = new Map();
  for (const p of posts) {
    const key = String(p.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!key) continue;
    const prev = byTitle.get(key);
    if (!prev || replyValue(p) > replyValue(prev)) byTitle.set(key, p);
  }
  return [...byTitle.values()];
}

// Order by "will a reply here get seen?", not by date alone.
// A heuristic: most replies come in the first day or two. A thread with 40 replies buries yours;
// one with zero may have no readers. 1-15 comments scores best.
// Age bands never overlap: the comment score (2-30) can reorder posts within a band, not across.
// This is a heuristic for ordering only, so the score is never shown as a percentage.
export function replyValue(p, now = Date.now()) {
  const ageH = Math.max(0, (now / 1000 - (p.created || 0)) / 3600);
  const fresh = ageH <= 24 ? 100 : ageH <= 72 ? 70 : ageH <= 168 ? 40 : Math.max(0, 10 - ageH / 168);
  const c = p.comments || 0;
  const room = c === 0 ? 18 : c <= 15 ? 30 : c <= 30 ? 18 : c <= 60 ? 8 : 2;
  return fresh + room;
}

// ───────── Step 4, screening: is the author stuck on the problem right now?
// Without the "asking vs telling" test, people launching their own product in r/SideProject
// get through as buyers.
function judgeSystem(productLine, pains) {
  return `You screen Reddit posts to find people who would BUY this product.

PRODUCT: ${productLine}
IT SOLVES: ${pains.join(' / ')}

Answer YES only if the AUTHOR is RIGHT NOW stuck on that exact problem — asking for help with it, complaining about it, or asking what others use for it.

Answer NO for all of these, even when the topic looks related:
(a) the author is showing off / launching / promoting something THEY built
(b) a success story or "how I did it" retrospective
(c) generic advice, tips, or a list of tools
(d) they merely belong to the same audience but are not stuck on this problem
(e) anything off-topic

The test: is this person ASKING FOR HELP, or TELLING others what they did?
Reply with exactly one word: YES or NO.`;
}

export function parseVerdict(raw) {
  const words = String(raw).toUpperCase().match(/\b(?:YES|NO)\b/g) || [];
  return words[words.length - 1] === 'YES';
}

export async function judgePosts(posts, productLine, pains, onProgress) {
  const sys = judgeSystem(productLine, pains);
  const verdicts = new Array(posts.length).fill(null);
  let done = 0, failed = 0, kept = 0, cursor = 0;

  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= posts.length) return;
      bail();
      const p = posts[i];
      try {
        const raw = await callModel(MODELS.FAST, sys,
          `Subreddit: r/${p.sub}\nTitle: ${p.title}\nBody: ${p.body.slice(0, 200)}`,
          { maxTokens: 400, temperature: 0 });
        if (parseVerdict(raw)) { verdicts[i] = true; kept++; }
      } catch (e) {
        if (e && e.name === 'Stopped') throw e;
        failed++;
      }
      done++;
      onProgress && onProgress({ done, total: posts.length, kept, failed,
                                 partial: posts.filter((_, k) => verdicts[k]) });
    }
  }

  await Promise.all(Array.from({ length: Math.min(RATE.JUDGE_CONCURRENCY, posts.length) }, worker));
  const out = posts.filter((_, i) => verdicts[i]);
  out.failed = failed;
  return out;
}

// ───────── Step 5: reply drafts
// Models invent things: first-person stories ("when we built X we hit the same wall"),
// tools that no longer exist, [placeholders]. The prompt forbids them and draftProblem()
// checks every draft, whichever function wrote it.
const REPLY_SYS = `You draft a Reddit comment for a founder replying to someone stuck on a problem.

Hard rules:
- Answer their actual question FIRST. Give real, usable advice even if they never click anything.
- Mention your own product at most once, near the end, casually, and say it's yours.
- NEVER invent tools, APIs or services. Only name things you are certain exist and work today.
- NEVER invent a personal story, a past experience, or "when we built X we found Y". You have no such memories.
- NEVER output placeholders like [name] or [tool].
- No marketing voice, no bullet lists, no "Hope this helps!".
- 60-110 words. Plain Reddit prose. Output the comment text only.`;

const HELP_ONLY_SYS = `You draft a Reddit comment that helps someone stuck on a problem.

Hard rules:
- Answer their actual question. Give real, usable advice.
- Do NOT mention any product, company, website or link of your own.
- NEVER invent tools, APIs or services. Only name things you are certain exist and work today.
- NEVER write in the first person about experiences: no "I've run into", "in my experience", "our team".
  You have no such memories.
- NEVER output placeholders like [name] or [tool].
- No marketing voice, no bullet lists, no "Hope this helps!".
- 60-110 words. Plain Reddit prose. Output the comment text only.`;

const PLACEHOLDER = /\[[A-Za-z][A-Za-z0-9 _-]{1,30}\](?!\()/;      // "[tool]", but not a markdown link
const FAKE_MEMORY = /\b(when|while) (we|i) (were |was )?(built|building|made|developed|launched)\b|\bwe (hit|ran into|found) (the |this )?same\b|\bin our (experience|case)\b/i;
// The no-product version may not use the first person for experiences at all.
const FAKE_MEMORY_STRICT = new RegExp(
  FAKE_MEMORY.source + '|' +
  "\\b(i'?ve|i have) (encountered|run into|seen|dealt with|struggled|had|been)\\b" + '|' +
  "\\bi (ran into|encountered|faced|dealt with|used to|once)\\b" + '|' +
  "\\b(my|our) (own )?(experience|team|company|startup|clients?|customers?)\\b" + '|' +
  "\\bone (issue|problem|thing) i\\b",
  'i');

export function draftProblem(txt, { strict = false } = {}) {
  if (!txt || !txt.trim()) return 'empty response';
  if (PLACEHOLDER.test(txt)) return 'unfilled placeholder';
  if ((strict ? FAKE_MEMORY_STRICT : FAKE_MEMORY).test(txt)) return 'invented a personal experience';
  return null;
}

async function draftWith(attempts, system, user, opts, strict) {
  const problems = [];
  for (const a of attempts) {
    try {
      const txt = await callModel(a.model, system, user, opts);
      const bad = draftProblem(txt, { strict });
      if (bad) { problems.push(`${a.label}: ${bad}`); continue; }
      return { text: txt, model: a.label, warnings: problems };
    } catch (e) {
      problems.push(`${a.label}: ${e.message.replace(/^Model call failed \([^)]*\):\s*/, '')}`);
    }
  }
  throw new Error('Draft failed · ' + problems.join(' | '));
}

const short = (m) => m.split('/').pop();

export async function draftReply(post, productLine) {
  const user = `Subreddit: r/${post.sub}\nTitle: ${post.title}\nBody: ${post.body}\n\nMy product: ${productLine}\n\nWrite the comment.`;
  return draftWith([
    { model: MODELS.WRITE, label: short(MODELS.WRITE) },
    { model: MODELS.WRITE_FALLBACK, label: short(MODELS.WRITE_FALLBACK) + ' (fallback)' },
    { model: MODELS.FAST, label: short(MODELS.FAST) + ' (last resort)' },
  ], REPLY_SYS, user, { maxTokens: 1400, temperature: 0.7 }, false);
}

export async function draftHelpOnly(post) {
  const user = `Subreddit: r/${post.sub}\nTitle: ${post.title}\nBody: ${post.body}\n\nWrite the comment.`;
  return draftWith([
    { model: MODELS.WRITE, label: short(MODELS.WRITE) },
    { model: MODELS.WRITE_FALLBACK, label: short(MODELS.WRITE_FALLBACK) + ' (fallback)' },
    { model: MODELS.FAST, label: short(MODELS.FAST) + ' (last resort)' },
  ], HELP_ONLY_SYS, user, { maxTokens: 900, temperature: 0.6 }, true);
}

// ───────── optional translation (set a language in Settings; empty = off)
export async function translate(text) {
  if (!creds.translateTo || !text) return null;
  const sys = `Translate the given English text into natural, plain ${creds.translateTo}.
Keep it faithful — do not summarize, do not add opinions, do not add anything not in the source.
Keep product names, subreddit names and URLs unchanged.
Output the translation only, nothing else.`;
  try {
    return await callModel(MODELS.FAST, sys, String(text).slice(0, TRANSLATE.MAX_CHARS), { maxTokens: 900, temperature: 0.1 });
  } catch {
    return null;      // the original text is shown instead
  }
}

// ───────── Step 6: subreddit rules check
// Self-promotion rules differ a lot. Some allow it "if relevant and actually helpful"; some confine
// it to a weekly thread; some ban it outright. Before you copy a draft that names your product,
// the subreddit's rules are fetched and checked. If they forbid it, you get a no-product version.
// Code decides the clear-cut cases; the model only judges the rest, and must quote the rule it used.
const RULES_CACHE = new Map();     // in memory, so it lasts only while the background worker is awake

export async function fetchSubredditRules(sub) {
  const key = sub.toLowerCase();
  const hit = RULES_CACHE.get(key);
  if (hit && Date.now() - hit.at < 86400000) return hit.data;
  const sf = ARCTIC.SUB_FIELDS ? `&fields=${ARCTIC.SUB_FIELDS}` : '';
  const url = `${ARCTIC.SUBREDDIT_SEARCH}?subreddit=${encodeURIComponent(sub)}&limit=1${sf}`;
  try {
    // This endpoint often answers the first request with 422 "Timeout" and the next one with data.
    let j = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await arcticGet(url, 25000);
      j = await r.json().catch(() => null);
      if (!(j && j.error && OVERLOAD_HINT.test(String(j.error)))) break;
      await sleep(ARCTIC.GAP_MS);
    }
    const d = (j && j.data && j.data[0]) || null;
    if (!d) return null;
    const text = [d.description, d.public_description].filter(Boolean).join('\n').slice(0, 3500);
    const data = { sub: d.display_name || sub, subscribers: d.subscribers || 0, text };
    RULES_CACHE.set(key, { at: Date.now(), data });
    return data;
  } catch { return null; }
}

// Promotion confined to certain threads or days: we don't control when you post, so it's blocked.
const PROMO_WORDS = /promot|advertis|self[-\s]?promo|shill|your (own )?(product|project|app|startup|business|link)|links? to/i;
const RULE_CONFINED = /(outside|only in|only on|only (allowed|permitted) (in|on)|except in|restricted to|confined to|limited to|keep\b[^.\n]{0,40}?\bto|(must|should) (go|be posted|be shared) (in|on))\s+(the\s+)?[^.\n]{0,50}(thread|megathread|sticky|monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i;
// Prohibition wording, used to catch a model that quotes a ban and still answers OK.
const RULE_FORBIDS = /\bno\s+(direct\s+)?(self[-\s]?)?(promo\w*|advertis\w*|selling|sales|soliciting|shilling)\b|\bforbidden\b|\bprohibited\b|\bnot\s+(allowed|permitted)\b|\bbanned\b|\b(do not|don'?t|never)\s+(self[-\s]?)?(promote|advertise|shill|plug)\b/i;

const COMPLY_SYS = `You check whether a draft Reddit COMMENT fits a subreddit's self-promotion rules.

CRITICAL CONTEXT — read this before anything else:
The draft is a COMMENT written as a reply under someone else's existing thread.
It is NOT a new post. It is NOT a link submission.
Many subreddit rules are written about POSTS ("no promotional posts", "posts must not...").
A rule about POSTS does not automatically govern COMMENTS — but a rule that says
"no self promotion" without qualifying, or that confines promotion to certain threads/days, DOES.
Read each rule carefully and note who it targets.

You get: (a) the subreddit's rules text, (b) the draft comment, which mentions the author's own product once.

Answer STRICT JSON only:
{"verdict":"OK" | "SOFT" | "BLOCKED",
 "rule":"the exact sentence from the rules your verdict rests on, or "no rule found"",
 "targets":"posts" | "comments" | "both" | "unclear",
 "reason":"one short sentence"}

- "BLOCKED": a rule bans self-promotion in comments too, or confines it to specific threads/days,
  or bans links/selling outright. The quoted sentence must actually say so.
- "SOFT": promotion is conditionally allowed (e.g. "unless it is relevant and actually helpful",
  "Exceptions: you can promote in a relevant reply") and this draft meets those conditions;
  or the rules only govern posts and say nothing about comments; or no relevant rule exists.
- "OK": the rules explicitly permit what this draft does, and the draft gives real value first.

CONSISTENCY RULE — this outranks your judgement:
The sentence you put in "rule" must SUPPORT your verdict. If the sentence forbids what the draft
does, the verdict is BLOCKED — you may not answer OK while quoting a prohibition.
When unsure, answer SOFT. Never answer OK just because the draft is well written.`;

// Check a model answer against the rule it quoted. Exported for tests.
export function reconcileVerdict(o) {
  let v = ['OK', 'SOFT', 'BLOCKED'].includes(o.verdict) ? o.verdict : 'SOFT';
  const ruleTxt = String(o.rule || '').trim();
  const noRule = !ruleTxt || /^no rule found$/i.test(ruleTxt);
  const targets = String(o.targets || 'unclear');
  let note = '';
  if (v === 'OK' && !noRule && RULE_FORBIDS.test(ruleTxt)) {
    v = (targets === 'posts') ? 'SOFT' : 'BLOCKED';
    note = targets === 'posts'
      ? ' (the quoted rule bans promotional posts, not comments; check it yourself)'
      : ' (the quoted rule is a ban, so this is treated as blocked)';
  }
  if (v === 'BLOCKED' && noRule) { v = 'SOFT'; note = ' (blocked without quoting a rule; check it yourself)'; }
  return { verdict: v, rule: noRule ? null : ruleTxt.slice(0, 300), targets,
           reason: (String(o.reason || '').slice(0, 200) + note).slice(0, 260) };
}

export async function checkCompliance(sub, draftText) {
  const rules = await fetchSubredditRules(sub);
  // No rules found is not a ban. Say so and let the user look.
  if (!rules || !rules.text) {
    return { verdict: 'SOFT', rule: null, unknownRules: true,
             reason: `Couldn't fetch the rules for r/${sub}. Read the sidebar and pinned posts before you post.`, rules: null };
  }

  // Only a confinement rule that is about promotion counts ("Memes only on Fridays" doesn't).
  const confined = rules.text.split(/(?<=[.!?\n])\s+/).map(x => x.match(RULE_CONFINED) && PROMO_WORDS.test(x) ? x : null).find(Boolean);
  if (confined) {
    // Quote the rule with some context so you can check the call yourself.
    return { verdict: 'BLOCKED', rule: confined.replace(/\s+/g, ' ').trim().slice(0, 300), hardGate: true,
             reason: `r/${sub} confines self-promotion to specific threads or days.`, rules };
  }

  try {
    const raw = await callModel(MODELS.FAST, COMPLY_SYS,
      `SUBREDDIT: r/${rules.sub} (${rules.subscribers} subscribers)\n\nRULES:\n${rules.text}\n\nDRAFT COMMENT (this is a reply, not a new post):\n${draftText}`,
      { maxTokens: 500, temperature: 0 });
    const o = firstJSON(raw, '{');
    if (!o) throw new Error('no JSON in the answer');
    return { ...reconcileVerdict(o), rules };
  } catch {
    return { verdict: 'SOFT', rule: null, reason: "The rules check didn't complete. Read the sidebar and pinned posts before you post.", rules };
  }
}
