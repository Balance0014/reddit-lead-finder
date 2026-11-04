// Offline tests: no browser, no network. fetch is stubbed per test.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrlInput, urlCandidates, parseArray, firstJSON, dedupeByTitle, replyValue, draftProblem,
  hardAudienceFilter, parseVerdict, reconcileVerdict, arcticOne, checkCompliance, deepSearch,
  callModel, setCredentials, painsToKeywords, fetchSiteText,
} from '../extension/lib.js';
import { exportReplied, mergeReplied, REPLIED_FORMAT } from '../extension/replied.js';

const realFetch = globalThis.fetch;
const FAKE_ACCOUNT = 'f'.repeat(32);   // a made-up account ID
afterEach(() => { globalThis.fetch = realFetch; setCredentials({}); });

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

test('full-width punctuation from CJK input is normalized', () => {
  assert.deepEqual(normalizeUrlInput('example。com'), { value: 'example.com', corrected: true });
  assert.deepEqual(normalizeUrlInput('  example.com  '), { value: 'example.com', corrected: false });
  assert.equal(normalizeUrlInput('ｅｘａｍｐｌｅ．ｃｏｍ').value, 'example.com');
  assert.equal(normalizeUrlInput('https：／／example。com').value, 'https://example.com');
});

test('url candidates: https first, www fallback, TLD guesses when none typed', () => {
  assert.deepEqual(urlCandidates('example.com'), ['https://example.com', 'https://www.example.com']);
  // No plain-http candidate: the extension only has https host permission.
  assert.deepEqual(urlCandidates('http://example.com'), ['https://example.com', 'https://www.example.com']);
  const guesses = urlCandidates('example');
  assert.equal(guesses[0], 'https://example.com');
  assert.ok(guesses.includes('https://example.ai'));
  // The guessed TLD goes after the host, not after a path or port.
  assert.equal(urlCandidates('acme/about')[0], 'https://acme.com/about');
  assert.equal(urlCandidates('acme:8080')[0], 'https://acme.com:8080');
  assert.deepEqual(urlCandidates('example.com:8080'), ['https://example.com:8080', 'https://www.example.com:8080']);
  assert.equal(urlCandidates('www.acme')[0], 'https://www.acme.com');
});

test('a page path with _ or ? is accepted, and the meta description keeps its apostrophes', async () => {
  const seen = [];
  globalThis.fetch = async (url) => { seen.push(String(url));
    return new Response(`<title>Acme</title><meta name="description" content="The world's simplest invoicing tool for freelancers"><meta property="og:description" content='Don"t chase clients'>`, { status: 200 }); };
  const site = await fetchSiteText('acme.com/about_us?ref=1');
  assert.equal(seen[0], 'https://acme.com/about_us?ref=1');
  assert.match(site.text, /META: The world's simplest invoicing tool/);
  assert.match(site.text, /OG: Don"t chase clients/);
});

test('parseArray accepts JSON and Python-style quotes, rejects junk', () => {
  assert.deepEqual(parseArray('Sure: ["a b", "c d"]'), ['a b', 'c d']);
  assert.deepEqual(parseArray("['a b', 'c d']"), ['a b', 'c d']);
  assert.equal(parseArray('no array here'), null);
});

test('firstJSON takes the first complete answer when the model adds a revised one', () => {
  const raw = 'Here is the output:\n```\n{"product": "a {braced} tool", "pains": ["a"]}\n```\nHowever, a revised version:\n```\n{"product": "other"}\n```';
  assert.equal(firstJSON(raw, '{').product, 'a {braced} tool');
  assert.deepEqual(parseArray('["a", "b"]\nOr maybe: ["c"]'), ['a', 'b']);
  assert.equal(firstJSON('no json here'), null);
});

test('dedupeByTitle keeps one post per title, the better one to reply to', () => {
  const now = Date.now() / 1000;
  const posts = [
    { id: 'a', title: 'How do I find a SaaS idea?', created: now - 30 * 86400, comments: 2 },
    { id: 'b', title: 'how do i find a saas idea', created: now - 3600, comments: 5 },
    { id: 'c', title: 'Something else', created: now, comments: 0 },
  ];
  const out = dedupeByTitle(posts).map(p => p.id).sort();
  assert.deepEqual(out, ['b', 'c']);
});

test('replyValue prefers fresh threads with some, but not many, comments', () => {
  const now = 1_800_000_000_000;
  const at = (hoursAgo, comments) => replyValue({ created: now / 1000 - hoursAgo * 3600, comments }, now);
  assert.ok(at(2, 8) > at(2, 80), 'a crowded thread ranks lower');
  assert.ok(at(2, 8) > at(200, 8), 'an old thread ranks lower');
  assert.ok(at(2, 8) > at(2, 0), 'zero comments is not the sweet spot');
  // Age bands don't overlap: comments reorder posts within a band, never across.
  assert.ok(at(5 * 24, 0) > at(8 * 24, 5), 'a 5-day-old empty thread beats an 8-day-old one');
  assert.ok(at(6 * 24, 100) > at(30 * 24, 5), 'a crowded 6-day-old thread beats a month-old one');
  assert.ok(at(70, 80) > at(100, 8) && at(20, 80) > at(30, 8), 'day and three-day bands hold too');
});

test('draftProblem catches placeholders and invented experiences', () => {
  assert.equal(draftProblem(''), 'empty response');
  assert.equal(draftProblem('Try [tool] for that.'), 'unfilled placeholder');
  assert.equal(draftProblem('I built [Plausible](https://plausible.io) for this.'), null, 'a markdown link is not a placeholder');
  assert.equal(draftProblem('When we built our app we hit the same wall.'), 'invented a personal experience');
  assert.equal(draftProblem("I've run into this a lot.", { strict: false }), null);
  assert.equal(draftProblem("I've run into this a lot.", { strict: true }), 'invented a personal experience');
  assert.equal(draftProblem('Talk to ten users before you write code.', { strict: true }), null);
});

test('hardAudienceFilter drops keywords naming the wrong audience', () => {
  const list = [{ kw: 'construction site problems' }, { kw: 'first paying customers' }];
  const { kept, dropped } = hardAudienceFilter(list, 'construction workers');
  assert.deepEqual(kept.map(x => x.kw), ['first paying customers']);
  assert.deepEqual(dropped.map(x => x.kw), ['construction site problems']);
  assert.equal(hardAudienceFilter(list, '').kept.length, 2);
  // Whole words only, and a word that's also in the product description doesn't count.
  assert.equal(hardAudienceFilter([{ kw: 'coworkers keep quitting' }], 'construction workers').kept.length, 1);
  assert.equal(hardAudienceFilter([{ kw: 'protect customer data' }], 'data analysts',
    'Privacy-friendly analytics. Owners feel uneasy handing over data').kept.length, 1);
  assert.equal(hardAudienceFilter([{ kw: 'data analyst salary' }], 'data analysts', 'privacy analytics').dropped.length, 1);
});

test('parseVerdict reads the last YES/NO as a whole word', () => {
  assert.equal(parseVerdict('YES'), true);
  assert.equal(parseVerdict('No.'), false);
  assert.equal(parseVerdict('At first yes, but final answer: NO'), false);
  assert.equal(parseVerdict('YES. I know this one; none of the rest apply.'), true);
});

test('when the model audience check fails, word-match drops still apply and gateFailed is set', async () => {
  setCredentials({ accountId: FAKE_ACCOUNT, apiToken: 't' });
  globalThis.fetch = async (url, opts) => {
    const sys = JSON.parse(opts.body).messages[0].content;
    const response = sys.startsWith('You filter') ? 'Sorry, I cannot help with that.'
      : JSON.stringify(['late client payments', 'construction site leads', 'chasing unpaid invoices']);
    return json(200, { success: true, result: { response } });
  };
  const r = await painsToKeywords(['clients pay late'], { audience: 'freelance designers', notAudience: 'construction workers' });
  assert.equal(r.gateFailed, true);
  assert.deepEqual(r.dropped, ['construction site leads']);
  assert.ok(r.keywords.length >= 2);
});

test('painsToKeywords says so when the word-match audience check drops every keyword', async () => {
  setCredentials({ accountId: FAKE_ACCOUNT, apiToken: 't' });
  globalThis.fetch = async () => json(200, { success: true, result: { response: JSON.stringify(['construction site leads', 'construction bids late']) } });
  await assert.rejects(() => painsToKeywords(['finding work'], { audience: 'freelancers', notAudience: 'construction workers' }),
    /audience check dropped all 2 keywords/);
});

test('reconcileVerdict: a quoted ban cannot come back OK, a block needs a quote', () => {
  assert.equal(reconcileVerdict({ verdict: 'OK', rule: 'No self-promotion.', targets: 'both' }).verdict, 'BLOCKED');
  assert.equal(reconcileVerdict({ verdict: 'OK', rule: 'No promotional posts.', targets: 'posts' }).verdict, 'SOFT');
  assert.equal(reconcileVerdict({ verdict: 'BLOCKED', rule: 'no rule found' }).verdict, 'SOFT');
  assert.equal(reconcileVerdict({ verdict: 'maybe' }).verdict, 'SOFT');
  assert.equal(reconcileVerdict({ verdict: 'OK', rule: 'Mention your product if it is relevant.' }).verdict, 'OK');
  assert.equal(reconcileVerdict({ verdict: 'OK', rule: 'Self-promotion is not permitted.', targets: 'both' }).verdict, 'BLOCKED');
  assert.equal(reconcileVerdict({ verdict: 'OK', rule: 'Do not promote your product in comments.', targets: 'comments' }).verdict, 'BLOCKED');
});

test('arcticOne: a "too heavy" 422 steps the limit down instead of waiting', async () => {
  const limits = [];
  globalThis.fetch = async (url) => {
    const limit = Number(new URL(url).searchParams.get('limit'));
    limits.push(limit);
    if (limit > 8) return json(422, { data: null, error: 'Timeout. Maybe slow down a bit' });
    return json(200, { data: Array.from({ length: 8 }, (_, i) => ({ id: 'p' + i })) });
  };
  const r = await arcticOne('SaaS', 'validate demand');
  assert.deepEqual(limits, [30, 15, 8]);
  assert.equal(r.posts.length, 8);
  assert.equal(r.capped, true);
});

test('arcticOne: a server error is reported as a failed lookup, not as zero posts', async () => {
  globalThis.fetch = async () => json(500, { error: 'Internal server error' });
  const r = await arcticOne('SaaS', 'validate demand');
  assert.equal(r.serverError, true);
  assert.deepEqual(r.posts, []);
});

test('arcticOne: a 429 waits for X-RateLimit-Reset, then retries', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429, headers: { 'x-ratelimit-reset': '0.001' } });
    return json(200, { data: [{ id: 'a1' }] });
  };
  const t0 = Date.now();
  const r = await arcticOne('SaaS', 'first paying customers');
  assert.equal(calls, 2);
  assert.equal(r.rate, false);
  assert.equal(r.posts.length, 1);
  assert.ok(Date.now() - t0 >= 1900, 'waited the reset time plus a margin');
});

test('deepSearch counts failed lookups instead of reading them as no posts', async () => {
  globalThis.fetch = async () => json(500, { error: 'Internal server error' });
  const list = await deepSearch(['first paying customers'], ['SaaS']);
  assert.equal(list.length, 0);
  assert.equal(list.failHits, 1);
});

test('arcticOne: searches titles and omits an empty keyword', async () => {
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); return json(200, { data: [] }); };
  await arcticOne('SaaS', 'validate demand');
  await arcticOne('SaaS', '   ');
  assert.match(urls[0], /[?&]title=validate%20demand/);
  assert.doesNotMatch(urls[1], /title=/);
});

test('checkCompliance: promotion confined to a weekly thread is blocked without a model call', async () => {
  let modelCalled = false;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.cloudflare.com')) { modelCalled = true; return json(200, { success: true, result: { response: '{}' } }); }
    return json(200, { data: [{ display_name: 'ExampleSub', subscribers: 1000,
      description: 'Rule 3: No self-promotion outside the Tuesday promo thread.' }] });
  };
  const r = await checkCompliance('ExampleSub', 'Here is advice. I built a tool for this.');
  assert.equal(r.verdict, 'BLOCKED');
  assert.equal(r.hardGate, true);
  assert.match(r.rule, /Tuesday/);
  assert.equal(modelCalled, false);
});

test('checkCompliance: other common confinement wordings are blocked in code too', async () => {
  for (const rule of ['Self-promotion is only allowed in the weekly thread.',
    'Please keep self-promotion to the weekly Feedback Friday thread.',
    'Promotional content must go in the pinned megathread.']) {
    globalThis.fetch = async (url) => {
      if (String(url).includes('api.cloudflare.com')) throw new Error('the model should not be called');
      return json(200, { data: [{ display_name: 'S', subscribers: 1, description: 'Be kind. ' + rule }] });
    };
    const r = await checkCompliance('ConfinedSub' + Math.random(), 'Advice. I built a tool for this.');
    assert.equal(r.hardGate, true, rule);
  }
});

test('checkCompliance: a confinement rule that is not about promotion is not a hard block', async () => {
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.cloudflare.com')) return json(200, { success: true, result: { response: '{"verdict":"OK","rule":"","targets":"both"}' } });
    return json(200, { data: [{ display_name: 'MemeSub', subscribers: 1000,
      description: 'Memes only on Fridays. Be kind to each other.' }] });
  };
  setCredentials({ accountId: FAKE_ACCOUNT, apiToken: 't' });
  const r = await checkCompliance('MemeSub' + Date.now(), 'Here is advice. I built a tool for this.');
  assert.notEqual(r.hardGate, true);
});

test('checkCompliance: rules that cannot be fetched are flagged, not treated as a ban', async () => {
  globalThis.fetch = async () => { throw new Error('offline'); };
  const r = await checkCompliance('UnreachableSub' + Date.now(), 'draft');
  assert.equal(r.verdict, 'SOFT');
  assert.equal(r.unknownRules, true);
});

test('callModel refuses to run without credentials and sends the token only to Cloudflare', async () => {
  await assert.rejects(() => callModel('@cf/x/y', 's', 'u'), /\(Settings\)/);
  const seen = [];
  globalThis.fetch = async (url, opts) => { seen.push({ url: String(url), auth: opts.headers.Authorization });
    return json(200, { success: true, result: { response: 'OK' } }); };
  setCredentials({ accountId: FAKE_ACCOUNT, apiToken: 'test-token' });
  assert.equal(await callModel('@cf/x/y', 's', 'u'), 'OK');
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/f{32}\/ai\/run\//);
  assert.equal(seen[0].auth, 'Bearer test-token');
});

test('callModel accepts both Workers AI response shapes', async () => {
  setCredentials({ accountId: FAKE_ACCOUNT, apiToken: 't' });
  globalThis.fetch = async () => json(200, { success: true, result: { choices: [{ message: { content: 'hi' } }] } });
  assert.equal(await callModel('@cf/x/y', 's', 'u'), 'hi');
  globalThis.fetch = async () => json(200, { success: true, result: { response: { a: 1 } } });
  assert.equal(await callModel('@cf/x/y', 's', 'u'), '{"a":1}');
  // Reasoning text is never returned as the answer.
  globalThis.fetch = async () => json(200, { success: true, result: { choices: [{ message: { content: '', reasoning_content: 'Let me think…' } }] } });
  await assert.rejects(() => callModel('@cf/x/y', 's', 'u'), /returned nothing/);
  // Errors read as text, not raw JSON.
  globalThis.fetch = async () => json(403, { success: false, errors: [{ code: 5035, message: 'Requires Workers Paid' }] });
  await assert.rejects(() => callModel('@cf/x/y', 's', 'u'), /Requires Workers Paid \(code 5035\)/);
});

test('replied list round-trips through export and import', () => {
  const mine = { abc123: { at: 2000, title: 'Old', sub: 'SaaS' } };
  const file = exportReplied({ abc123: { at: 1000, title: 'Older', sub: 'SaaS' }, def456: { at: 3000, title: 'New', sub: 'startups' } });
  const { merged, added, already, skipped } = mergeReplied(mine, file);
  assert.equal(added, 1);
  assert.equal(already, 1);
  assert.equal(skipped, 0);
  assert.equal(merged.abc123.at, 1000, 'the earlier timestamp wins');
  assert.equal(merged.def456.title, 'New');
});

test('import rejects foreign files and skips bad entries', () => {
  assert.throws(() => mergeReplied({}, 'not json'), /valid JSON/);
  assert.throws(() => mergeReplied({}, JSON.stringify({ replied: {} })), /replied list/);
  const { added, skipped } = mergeReplied({}, JSON.stringify({ format: REPLIED_FORMAT,
    replied: { good1: { at: 1 }, 'bad id!': { at: 1 }, good2: { at: 'x' } } }));
  assert.equal(added, 1);
  assert.equal(skipped, 2);
});

test('fetchSubredditRules retries when the endpoint says it is busy', async () => {
  const { fetchSubredditRules } = await import('../extension/lib.js');
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return json(422, { data: null, error: 'Timeout. Maybe slow down a bit' });
    return json(200, { data: [{ display_name: 'RetrySub', subscribers: 5, description: 'Be nice.' }] });
  };
  const r = await fetchSubredditRules('RetrySub' + Date.now());
  assert.equal(calls, 2);
  assert.equal(r.text, 'Be nice.');
});
