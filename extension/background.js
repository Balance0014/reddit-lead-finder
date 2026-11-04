// Reddit Lead Finder · background run orchestration.
// Two stages: the probe (read the product, generate keywords, sample each one; you pick)
// and the search (only the keywords you picked; screen posts as they arrive).
// A run takes minutes and the panel can close at any time, so all state lives in chrome.storage.local.
import { fetchSiteText, analyzeProduct, painsToKeywords, probeKeywords,
         deepSearch, judgePosts, draftReply, translate, setStopCheck, Stopped,
         checkCompliance, draftHelpOnly, replyValue, dedupeByTitle, setCredentials } from './lib.js';
import { LIMITS, DEFAULT_SUBS, KEYS } from './config.js';

const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const clock = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

const ALARM = 'rlf_keepalive';

// Hard ceiling for a whole run, so a missed timeout somewhere can't leave it "running" forever.
// LIMITS.MAX_PICKS keeps a search under it.
const RUN_HARD_LIMIT_MS = 25 * 60 * 1000;
let runWatchdog = null;
let timedOut = null;      // set by the watchdog, so the stop it causes is reported as a timeout
function armWatchdog(what) {
  clearTimeout(runWatchdog);
  timedOut = null;
  runWatchdog = setTimeout(async () => {
    const s = await getState();
    if (!s.running) return;
    timedOut = `${what} was still running after ${RUN_HARD_LIMIT_MS / 60000} minutes and was stopped. Arctic Shift or Workers AI may be slow; try again.`;
    stopFlag = true;
    await setState({ running: false, error: timedOut, errorAt: Date.now(), progress: { phase: 'error', text: 'Timed out' } });
    keepAlive(false);
  }, RUN_HARD_LIMIT_MS);
}
function disarmWatchdog() { clearTimeout(runWatchdog); runWatchdog = null; }

let stopFlag = false;
setStopCheck(() => stopFlag);

// Only one probe or search runs at a time. A new one stops the previous run and waits until its
// loop has actually exited, so two runs never share the stop flag or write over each other's state.
let current = null;
async function exclusive(fn) {
  const prev = current;
  const run = (async () => {
    if (prev) { stopFlag = true; await prev; }
    stopFlag = false;
    await fn();
  })();
  current = run;
  try { await run; } finally { if (current === run) current = null; }
}

// Clicking the toolbar icon opens the side panel.
chrome.runtime.onInstalled.addListener((details) => {
  chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
  if (details.reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

async function setState(patch) {
  const cur = (await chrome.storage.local.get(KEYS.STATE))[KEYS.STATE] || {};
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ [KEYS.STATE]: next });
  return next;
}
const getState = async () => (await chrome.storage.local.get(KEYS.STATE))[KEYS.STATE] || {};

async function loadCredentials() {
  const s = (await chrome.storage.local.get(KEYS.SETTINGS))[KEYS.SETTINGS] || {};
  setCredentials(s);
  return s;
}

// An MV3 service worker is shut down after about 30 idle seconds, and a run has long idle gaps
// (pauses between Arctic Shift requests, rate-limit waits). A 20-second alarm keeps it alive.
function keepAlive(on) {
  if (on) chrome.alarms.create(ALARM, { periodInMinutes: 0.34 });
  else chrome.alarms.clear(ALARM);
}
chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== ALARM) return;
  const s = await getState();
  if (!s.running) keepAlive(false);
});

async function endRun(e, extra = {}) {
  if (timedOut) {
    await setState({ running: false, error: timedOut, errorAt: Date.now(), ...extra,
                     progress: { phase: 'error', text: 'Timed out. Results so far are kept.' } });
  } else if (e instanceof Stopped || e.name === 'Stopped') {
    // Stopping is not an error: keep whatever was found.
    await setState({ running: false, error: null, ...extra,
                     progress: { phase: 'stopped', text: extra.stoppedText || 'Stopped. Results so far are kept.' } });
  } else {
    await setState({ running: false, error: e.message || String(e), errorAt: Date.now(),
                     progress: { phase: 'error', text: 'Run failed' } });
  }
}

// ───────── stage 1: read the product → keywords → sample each keyword
async function runProbe(url) {
  const t0 = Date.now();
  keepAlive(true); armWatchdog('Product analysis');
  try {
    await loadCredentials();
    await setState({ running: true, stage: 'probe', error: null,
                     keywords: null, results: null, drafts: {}, startedAt: t0,
                     progress: { phase: 'fetch', text: 'Opening your website…' } });

    const site = await fetchSiteText(url);
    await setState({ site: { title: site.title, url: site.url },
                     progress: { phase: 'fetch', text: 'Site loaded · working out what your product does…' } });

    const { productLine, audience, notAudience, pains } = await analyzeProduct(site);
    // Show the audience right away: if it's wrong, you can stop now instead of after the probe.
    await setState({ productLine, audience, notAudience, pains,
                     progress: { phase: 'kw', text: `Buyers: ${audience} · ${plural(pains.length, 'problem')} · writing keywords…` } });

    const kwRes = await painsToKeywords(pains, { audience, notAudience, productLine }, (p) => {
      setState({ progress: { phase: 'kw', text: `Writing keywords for problem ${p.done + 1}/${p.total}: ${p.pain}` } });
    });
    const kws = kwRes.keywords;
    await setState({ kwDropped: kwRes.dropped, kwGateFailed: kwRes.gateFailed,
                     progress: { phase: 'probe',
                       text: `${plural(kws.length, 'keyword')}${kwRes.dropped.length ? ` · ${kwRes.dropped.length} dropped by the audience check` : ''} · sampling Reddit for ${kws.length === 1 ? 'it' : 'each'}…` } });

    const probeT0 = Date.now();
    await probeKeywords(kws, (p) => {
      const spent = (Date.now() - probeT0) / 1000;
      const left = Math.round(spent / p.done * (p.total - p.done));
      const eta = left > 90 ? ` · about ${Math.ceil(left / 60)} min left` : left > 0 ? ` · about ${left} s left` : '';
      setState({ keywords: p.partial, progress: { phase: 'probe',
        text: `Sampling ${p.done}/${p.total} · "${p.kw}": ${p.unknown ? 'lookup failed' : `${p.recent} recent`}${eta}` } });
    }).then((probed) => setState({
      running: false, stage: 'picked', keywords: probed, selected: [],
      progress: { phase: 'probeDone',
        text: `${plural(probed.length, 'keyword')} ready in ${clock(Date.now() - t0)} · pick some, then search` },
    }));
  } catch (e) {
    await endRun(e);
  } finally {
    disarmWatchdog();
    keepAlive(false);
  }
}

// ───────── stage 2: search the picked keywords, screening posts while the search runs
// Searching every subreddit takes many minutes. Screening consumes the queue in the gaps,
// and every match goes to the panel immediately, so the first people show up within a minute or two.
async function runSearch(picked) {
  const t0 = Date.now();
  keepAlive(true); armWatchdog('Search');
  try {
    await loadCredentials();
    const s0 = await getState();
    await setState({ running: true, stage: 'search', error: null, results: null, screened: null, rawCount: 0, startedAt: t0,
                     progress: { phase: 'search', text: `Searching ${plural(picked.length, 'keyword')}…` } });

    const pending = [];
    const kept = [];
    let searchDone = false, judged = 0, rawTotal = 0, unscreened = 0;
    const CAP = LIMITS.MAX_POSTS_TO_JUDGE;

    const subsNow = DEFAULT_SUBS.slice(0, LIMITS.SUBS_TO_SEARCH);
    const searchTask = deepSearch(picked, subsNow, (p) => {
      rawTotal = p.found;
      if (p.fresh && p.fresh.length) pending.push(...p.fresh);
      setState({ rawCount: p.found, progress: { phase: 'search',
        text: `Searched ${p.done}/${p.total} · ${plural(p.found, 'post')} found · ${plural(kept.length, 'match', 'matches')}`
            + `${p.rateHits ? ` · rate-limited ${p.rateHits}×` : ''}`
            + `${p.failHits ? ` · ${plural(p.failHits, 'lookup')} failed, so some posts may be missing` : ''}` } });
    });

    const judgeTask = (async () => {
      while (!searchDone || pending.length) {
        if (stopFlag) return;
        if (!pending.length) { await new Promise(r => setTimeout(r, 400)); continue; }
        if (judged >= CAP) { pending.length = 0; continue; }
        const batch = pending.splice(0, Math.min(12, CAP - judged));
        judged += batch.length;
        const got = await judgePosts(batch, s0.productLine || '', s0.pains || [], null);
        unscreened += got.failed || 0;
        if (got.length) {
          for (const g of got) { if (!stopFlag) g.titleTr = await translate(g.title); }
          const merged = dedupeByTitle([...kept, ...got]).sort((a, b) => replyValue(b) - replyValue(a));
          kept.length = 0; kept.push(...merged);
          await setState({ results: [...kept], stage: 'search',
            progress: { phase: 'judge',
              text: `Screened ${judged}${unscreened ? ` (${unscreened} failed)` : ''} · ${plural(kept.length, 'match', 'matches')}${searchDone ? '' : ' · search still running'}` } });
        }
      }
    })().catch((e) => { if (!(e && e.name === 'Stopped')) throw e; });   // the search side reports the stop

    const searched = await searchTask;
    searchDone = true;
    await judgeTask;

    // Failures stay visible at the end, or "none matched" would hide a search that mostly failed.
    const jobs = picked.length * subsNow.length;
    const gaps = [
      searched.failHits || searched.rateHits ? `${searched.failHits + searched.rateHits} of ${jobs} lookups failed` : '',
      unscreened ? `${plural(unscreened, 'post')} couldn't be screened (model calls failed)` : '',
    ].filter(Boolean).join(' · ');
    // Only the first CAP posts are screened; say so when more were found.
    const of = judged < rawTotal ? `${judged} screened (${rawTotal} found; the rest weren't screened)` : plural(rawTotal, 'post');
    await setState({
      running: false, stage: 'done', results: [...kept], rawCount: rawTotal, screened: judged,
      progress: { phase: 'done',
        text: (!rawTotal ? (gaps ? 'No posts found' : 'No posts found. Try other keywords.')
          : kept.length ? `${plural(kept.length, 'match', 'matches')} from ${of} · ${clock(Date.now() - t0)}`
          : `${judged < rawTotal ? `None of the ${judged} screened posts matched (${rawTotal} found; the rest weren't screened)`
              : rawTotal === 1 ? "The one post found didn't match" : `None of the ${rawTotal} posts matched`}${gaps ? '' : '. Try other keywords.'}`)
          + (gaps ? ` · ${gaps}` : '') },
    });
  } catch (e) {
    const cur = await getState();
    await endRun(e, { stage: cur.results?.length ? 'done' : cur.stage,
                      stoppedText: cur.results?.length
                        ? `Stopped. Kept ${plural(cur.results.length, 'match', 'matches')}.`
                        : 'Stopped. No matches yet.' });
  } finally {
    disarmWatchdog();
    keepAlive(false);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === 'PROBE') {
    getState().then(s => {
      if (s.running) { sendResponse({ ok: false, error: 'The previous run is still going.' }); return; }
      exclusive(() => runProbe(msg.url));
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'SEARCH') {
    getState().then(s => {
      // "Skip the rest · search": a running sample is stopped first (exclusive waits for it to exit).
      if (s.running && !(msg.replaceProbe && s.stage === 'probe')) { sendResponse({ ok: false, error: 'The previous run is still going.' }); return; }
      if (!msg.keywords || !msg.keywords.length) { sendResponse({ ok: false, error: 'Pick at least one keyword.' }); return; }
      setState({ selected: msg.keywords }).then(() => exclusive(() => runSearch(msg.keywords)));
      sendResponse({ ok: true });
    });
    return true;
  }
  if (msg.type === 'DRAFT') {
    getState().then(async (s) => {
      try {
        await loadCredentials();
        const post = (s.results || []).find(p => p.id === msg.id);
        if (!post) throw new Error("Couldn't find that post.");
        // 1. Draft a reply that mentions your product once.
        const d = await draftReply(post, s.productLine || '');
        // 2. Check it against the subreddit's rules. Only an explicit ban swaps it for the
        //    no-product version; the original stays available.
        const comp = await checkCompliance(post.sub, d.text);
        d.compliance = { verdict: comp.verdict, reason: comp.reason,
                         rule: comp.rule || null, unknownRules: !!comp.unknownRules };
        if (comp.verdict === 'BLOCKED') {
          // If the no-product version fails, keep the product draft and say what to do with it.
          try {
            const h = await draftHelpOnly(post);
            d.promoText = d.text;
            d.text = h.text;
            d.model = `${h.model} · no-product version (rules restrict promotion)`;
          } catch (e) {
            d.compliance.reason += ` Writing a version without your product failed (${e.message.replace(/^Draft failed · /, '')}), so take the product out yourself before posting.`;
          }
        }
        d.textTr = await translate(d.text);
        d.bodyTr = post.body ? await translate(post.body) : null;
        const latest = await getState();
        await setState({ drafts: { ...(latest.drafts || {}), [msg.id]: d } });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: e.message || String(e) });
      }
    });
    return true;
  }
  if (msg.type === 'STOP') {
    stopFlag = true;
    (async () => {
      await setState({ progress: { phase: 'stopping', text: 'Stopping after the current step…' } });
      sendResponse({ ok: true });
      // The loop exits at its next check (waits are cut short; a request in flight can take up to
      // 45 s) and writes the stopped state itself. If Chrome restarted the worker, there is no
      // loop left, so the state is fixed here. A new run still waits for an old loop to exit.
      if (current) await Promise.race([current, new Promise(r => setTimeout(r, 50000))]);
      const s = await getState();
      if (s.running) {
        await setState({ running: false, error: null,
          progress: { phase: 'stopped', text: 'Stopped. Results so far are kept.' } });
        keepAlive(false);
      }
    })();
    return true;
  }
  if (msg.type === 'RESET') {
    chrome.storage.local.remove(KEYS.STATE).then(() => sendResponse({ ok: true }));
    return true;
  }
});
