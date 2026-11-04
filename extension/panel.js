// Reddit Lead Finder · side panel. It sends commands and renders the state background.js stores.
import { normalizeUrlInput } from './lib.js';
import { COST, CALLS, KEYS, LIMITS, PROBE } from './config.js';
import { exportReplied, mergeReplied } from './replied.js';

const $ = (id) => document.getElementById(id);

const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// Neurons → share of the daily free allowance, and what it would cost on Workers Paid past it.
// Rounded to two significant figures: these are estimates.
const round2 = (n) => { const p = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(n, 1))) - 1); return Math.round(n / p) * p; };
function moneyLine(fastCalls, writeCalls = 0, upTo = false) {
  const n = fastCalls * COST.NEURONS.fast + writeCalls * COST.NEURONS.write;
  const usd = n / 1000 * COST.USD_PER_1K;
  const pct = (n / COST.FREE_DAILY * 100);
  const money = usd < 0.01 ? 'under $0.01' : `≈ $${usd.toFixed(2)}`;
  return `· ${upTo ? 'up to ' : '~'}${round2(n).toLocaleString('en-US')} neurons, ${pct < 1 ? 'under 1' : pct.toFixed(0)}% of the free daily allowance (${money} on Workers Paid once it's used up)`;
}

const getDone = async () => (await chrome.storage.local.get(KEYS.REPLIED))[KEYS.REPLIED] || {};
let repliedMap = {};
async function markDone(id, title, sub) {
  const d = await getDone();
  d[id] = { at: Date.now(), title: String(title || '').slice(0, 120), sub };
  await chrome.storage.local.set({ [KEYS.REPLIED]: d });
}
const PHASE_PCT = { fetch: 8, kw: 20, probe: 45, probeDone: 50, search: 75, judge: 92, done: 100, error: 100 };

// Arctic Shift stores 0 comments and 1 point until it refreshes a post, about 36 hours after posting.
const countsIn = (p) => p.comments > 0 || p.score > 1 || Date.now() / 1000 - p.created > 36 * 3600;
const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// Round first, then pick the unit, so 59.6 minutes reads "1h ago", not "60m ago".
const ago = (ts) => {
  const min = Math.round((Date.now() / 1000 - ts) / 60);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return `${Math.max(1, Math.round(d / 30))}mo ago`;
};

const getState = async () => (await chrome.storage.local.get(KEYS.STATE))[KEYS.STATE] || {};

$('kwrank').textContent = `ranked by recent posts in a sample from ${PROBE.SAMPLE_SUBS.map(s => 'r/' + s).join(', ')}`;
$('recentDays').textContent = PROBE.RECENT_DAYS;

(() => {
  const el = $('ver');
  if (!el) return;
  let v = 'dev';
  try { v = chrome.runtime.getManifest().version; } catch {}
  el.textContent = 'v' + v;
})();

async function checkSetup() {
  const s = (await chrome.storage.local.get(KEYS.SETTINGS))[KEYS.SETTINGS] || {};
  const ready = !!(s.accountId && s.apiToken);
  $('needSetup').hidden = ready;
  return ready;
}
chrome.storage.onChanged.addListener((changes) => { if (changes[KEYS.SETTINGS]) checkSetup(); });

let picked = null;
let userTouchedPicks = false;   // once you change the picks, the defaults stop overriding them
let dismissedErr = false;
let runStartedAt = null;

// The timer ticks on its own, so you can tell the run is alive even when the background is quiet.
setInterval(() => {
  const el = $('elapsed');
  if (!el || el.hidden || !runStartedAt) return;
  const sec = Math.floor((Date.now() - runStartedAt) / 1000);
  const m = Math.floor(sec / 60), ss = String(sec % 60).padStart(2, '0');
  el.textContent = `Running ${m}:${ss} · you can close this panel; the run continues`;
}, 1000);

function complyBar(d) {
  const c = d.compliance || {};
  const map = {
    OK:      { cls: 'ok',    icon: '✓', title: 'This subreddit allows a light mention of your product' },
    SOFT:    { cls: 'warn',  icon: '!', title: 'Not sure this subreddit allows it · read the rules and the draft before posting' },
    BLOCKED: { cls: 'block', icon: '⛔', title: d.promoText
      ? 'This subreddit bans or restricts self-promotion · switched to a no-product version'
      : 'This subreddit bans or restricts self-promotion · the draft below still mentions your product' },
  };
  const m = map[c.verdict] || map.SOFT;
  const unknown = c.unknownRules
    ? `<span class="cwarn">⚠️ Couldn't fetch this subreddit's rules, so the draft wasn't checked against them and still mentions your product. Read the sidebar and pinned posts before posting.</span>` : '';
  const rule = c.rule ? `<span class="crule">Based on: “${esc(c.rule)}”</span>` : '';
  return `<div class="comply ${m.cls}">
    <b>${m.icon} ${esc(m.title)}</b>
    ${c.reason && !c.unknownRules ? `<span>${esc(c.reason)}</span>` : ''}
    ${rule}${unknown}
  </div>`;
}

function render(s) {
  const running = !!s.running;
  $('go').disabled = running;
  $('go').textContent = running ? 'Running…' : 'Start';
  if (s.site && s.site.url && !$('url').value) $('url').value = s.site.url;

  const showStatus = running || (s.progress && s.progress.phase);
  $('status').hidden = !showStatus;
  if (showStatus && s.progress) {
    const isErr = s.progress.phase === 'error';
    $('barfill').style.width = (isErr ? 100 : (PHASE_PCT[s.progress.phase] || 0)) + '%';
    $('barfill').style.background = isErr ? 'var(--red)' : 'var(--amber)';
    $('statusText').textContent = s.progress.text || '';
    $('stop').hidden = !running;
    $('stop').disabled = s.progress.phase === 'stopping';
    $('stop').textContent = s.progress.phase === 'stopping' ? 'Stopping…' : 'Stop';
    runStartedAt = running ? (s.startedAt || runStartedAt || Date.now()) : null;
    $('elapsed').hidden = !running;
    const bits = [];
    if (s.productLine) bits.push(`<div>Your product: ${esc(s.productLine)}</div>`);
    // A wrong audience is the costliest mistake, since every later step builds on it. Show it early.
    if (s.audience) {
      bits.push(`<div class="aud">Audience: <b>${esc(s.audience)}</b>` +
                (s.notAudience ? ` <span>(not: ${esc(s.notAudience)})</span>` : '') +
                `<span class="audtip">Wrong? ${running ? 'Stop and try' : 'Try'} a clearer page, such as /about.</span></div>`);
    }
    if (s.pains && s.pains.length) {
      bits.push('<div style="margin-top:5px">Problems it solves: ' + s.pains.map(p => `<code>${esc(p)}</code>`).join('') + '</div>');
    }
    if (s.kwDropped && s.kwDropped.length) {
      bits.push(`<div class="dropped">${plural(s.kwDropped.length, 'keyword')} dropped by the audience check: ` +
                s.kwDropped.map(k => `<code>${esc(k)}</code>`).join('') + '</div>');
    }
    if (s.kwGateFailed) {
      bits.push(`<div class="dropped">The model's audience check didn't work, so only the word-match filter ran. Skip any keywords that look off-target.</div>`);
    }
    $('meta').innerHTML = bits.join('');
  }

  // Errors are stored, so hide ones older than 5 minutes and label older ones as "last attempt".
  const errAge = s.errorAt ? (Date.now() - s.errorAt) / 60000 : 999;
  const showErr = !!s.error && !dismissedErr && errAge < 5;
  $('err').hidden = !showErr;
  if (showErr) {
    $('errText').textContent = s.error;
    $('errtitle').textContent = errAge > 0.5 ? `Last attempt failed (${Math.round(errAge)} min ago)` : 'Run failed';
  }

  // ── keyword picker
  const kws = s.keywords;
  $('kwbox').hidden = !(kws && kws.length);
  if (kws && kws.length) {
    // Default picks follow the ranking (top 3 sampled keywords) until you change them yourself.
    const probedKws = kws.filter(k => !k.pending);
    if (!userTouchedPicks) picked = new Set(probedKws.slice(0, 3).map(k => k.kw));
    if (picked === null) picked = new Set();
    const dead = kws.filter(k => !k.recent && !k.unknown && !k.pending).length;
    const unk = kws.filter(k => k.unknown).length;
    const pend = kws.filter(k => k.pending).length;
    $('kwcount').innerHTML = `${plural(kws.length, 'keyword')} · <b style="color:var(--amber)">${picked.size}</b> checked`
      + (pend ? ` <span class="dim">· ${pend} queued</span>` : '')
      + (dead ? ` <span class="dim">· ${dead} with nothing recent</span>` : '')
      + (unk ? ` <span style="color:var(--red)">· ${plural(unk, 'lookup')} failed</span>` : '');
    $('kwlist').innerHTML = kws.map(k => {
      // Three states that must look different: queued, checked with zero results, lookup failed.
      // A failed lookup shown as "zero" would get a good keyword crossed off.
      const cold = !k.recent && !k.unknown && !k.pending;
      const stat = k.pending
        ? 'queued, not sampled yet'
        : (k.unknown
            ? "⚠️ Lookup failed (Arctic Shift was busy or rate-limited). That doesn't mean nobody says this; you can still search it."
            : (k.total
                ? `${k.total} in the sample, <b>${k.recent}</b> recent`
                : 'nobody in the sample says this'));
      const samples = (k.titles && k.titles.length)
        ? `<span class="kwsample">${k.titles.map(t => '“' + esc(t) + '”').join('<br>')}</span>` : '';
      return `
      <li class="kw ${picked.has(k.kw) ? 'on' : ''} ${cold ? 'cold' : ''} ${k.unknown ? 'unknown' : ''} ${k.pending ? 'pending' : ''}" data-kw="${esc(k.kw)}">
        <span class="chk">${picked.has(k.kw) ? '✓' : ''}</span>
        <span class="kwtext">
          <span class="kwname">${esc(k.kw)}</span>
          <span class="kwstat">${stat}</span>
          ${samples}
        </span>
      </li>`; }).join('');
    // You often know what to search after the first few keywords, so searching isn't locked during the probe.
    const probing = running && s.stage === 'probe';
    $('search').disabled = (running && !probing) || picked.size === 0;
    $('search').textContent = running
      ? (probing ? `Skip the rest · search ${plural(picked.size, 'keyword')}` : 'Searching…')
      : `Search ${plural(picked.size, 'keyword')}`;
  }

  // ── results
  const rs = s.results;
  $('results').hidden = !rs;
  if (!rs) return;
  $('rcount').textContent = rs.length ? `${rs.length} ${rs.length === 1 ? 'post' : 'posts'} worth a reply` : 'No matches this run';
  $('rsub').textContent = !s.rawCount ? ''
    : s.screened && s.screened < s.rawCount ? `${s.screened} of ${plural(s.rawCount, 'post')} screened` : `out of ${plural(s.rawCount, 'post')}`;

  $('list').innerHTML = rs.map(p => {
    const d = (s.drafts || {})[p.id];
    const doneAt = repliedMap[p.id];
    return `<li data-id="${esc(p.id)}" class="${doneAt ? 'replied' : ''}">
      ${doneAt ? `<div class="donetag">✓ Draft copied ${ago(doneAt.at / 1000)}</div>` : ''}
      <div class="ptitle"><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.title)}</a></div>
      ${p.titleTr ? `<div class="tr">${esc(p.titleTr)}</div>` : ''}
      <div class="pmeta">
        <span>r/${esc(p.sub)}</span>${countsIn(p) ? `<span>${plural(p.comments, 'comment')}</span>
        <span>${plural(p.score, 'point')}</span>` : '<span class="dim">no counts yet</span>'}<span>${ago(p.created)}</span>
        ${p.matchedKw ? `<span class="dim">matched “${esc(p.matchedKw)}”</span>` : ''}
      </div>
      ${d && d.bodyTr ? `<div class="body-tr"><b>Post</b>${esc(d.bodyTr)}</div>` : ''}
      <div class="pacts">
        <button class="sec act-open">Open post</button>
        <button class="sec act-draft">${d ? 'Redraft' : 'Draft a reply'}</button>
      </div>
      ${d && d.compliance ? complyBar(d) : ''}
      ${d ? `<div class="draft">${esc(d.text)}</div>
             ${d.textTr ? `<div class="draft-tr">${esc(d.textTr)}</div>` : ''}
             <div class="draftfoot"><button class="sec act-copy">Copy draft</button>
             ${d.promoText ? `<button class="sec act-copy-promo">Copy version with product</button>` : ''}
             <span class="badge">${esc(d.model)}</span></div>` : ''}
    </li>`;
  }).join('');
}

// ── events
$('go').addEventListener('click', async () => {
  if (!(await checkSetup())) { chrome.runtime.openOptionsPage(); return; }
  const typed = $('url').value.trim();
  if (!typed) { $('url').focus(); return; }
  const { value: url, corrected } = normalizeUrlInput(typed);
  if (url !== $('url').value) $('url').value = url;
  const fixNote = corrected ? `\n(corrected "${typed}" to "${url}")` : '';
  if (!confirm(`Analyze "${url}"?${fixNote}\n\n· takes about 3 minutes, longer if Arctic Shift is slow\n${moneyLine(CALLS.probeFast)}\n· you can press Stop at any time`)) return;
  picked = null; dismissedErr = false; userTouchedPicks = false;
  $('go').disabled = true;
  const r = await chrome.runtime.sendMessage({ type: 'PROBE', url });
  if (r && !r.ok) { $('err').hidden = false; $('errtitle').textContent = "Can't start"; $('errText').textContent = r.error; $('go').disabled = false; }
});

$('url').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('go').click(); });
$('errClose').addEventListener('click', () => { dismissedErr = true; $('err').hidden = true; });
$('openOptions').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
$('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());

$('stop').addEventListener('click', async () => {
  $('stop').disabled = true; $('stop').textContent = 'Stopping…';
  await chrome.runtime.sendMessage({ type: 'STOP' });
});

$('reset').addEventListener('click', async () => {
  const s = await getState();
  if (s.running) { alert('A run is still going. Press Stop first, then Reset.'); return; }
  const cost = (s.keywords && s.keywords.length) ? '\n\nThis clears the keywords and results from this run; running again takes a few minutes. Your replied list is kept.' : '';
  if (!confirm('Clear this run and start over?' + cost)) return;
  await chrome.runtime.sendMessage({ type: 'RESET' });
  picked = null; lastStamp = 0; dismissedErr = false; userTouchedPicks = false;
  $('url').value = '';
  for (const id of ['status', 'results', 'err', 'kwbox']) $(id).hidden = true;
});

$('kwlist').addEventListener('click', (e) => {
  const li = e.target.closest('li.kw'); if (!li) return;
  const kw = li.dataset.kw;
  userTouchedPicks = true;
  if (picked.has(kw)) picked.delete(kw);
  else if (picked.size >= LIMITS.MAX_PICKS) { alert(`Pick up to ${LIMITS.MAX_PICKS} keywords. Each one adds about 2 minutes to the search, and a run stops after 25 minutes.`); return; }
  else picked.add(kw);
  getState().then(render);
});

$('search').addEventListener('click', async () => {
  if (!picked || !picked.size) return;
  const cur = await getState();
  const restWords = (cur.keywords || []).filter(k => k.pending).length;
  const probing = cur.running && cur.stage === 'probe' && restWords > 0;
  const judgeCalls = LIMITS.MAX_POSTS_TO_JUDGE;
  const head = probing
    ? `Skip the remaining ${plural(restWords, 'keyword')} and search ${picked.size === 1 ? 'this one' : `these ${picked.size}`} now?\n\n· sampling stops first (results so far are kept)`
    : `Search ${plural(picked.size, 'keyword')}?`;
  if (!confirm(`${head}\n· takes about ${picked.size * 2} minutes, longer if Arctic Shift is slow\n${moneyLine(judgeCalls, 0, true)}\n· the search itself is free (Arctic Shift)\n· you can press Stop at any time`)) return;
  $('search').disabled = true;
  // During sampling, the background stops the sample and starts the search once it has exited.
  if (probing) $('search').textContent = 'Stopping the sample…';
  const r = await chrome.runtime.sendMessage({ type: 'SEARCH', keywords: [...picked], replaceProbe: probing });
  if (r && !r.ok) { $('err').hidden = false; $('errtitle').textContent = "Can't start"; $('errText').textContent = r.error; $('search').disabled = false; }
});

function flash(btn) {
  const orig = btn.dataset.orig || btn.textContent;
  btn.dataset.orig = orig;
  btn.textContent = 'Copied ✓';
  setTimeout(() => { btn.textContent = orig; }, 1600);
}

$('list').addEventListener('click', async (e) => {
  const li = e.target.closest('li'); if (!li) return;
  const id = li.dataset.id;
  const s = await getState();
  const post = (s.results || []).find(p => p.id === id);
  if (!post) return;

  if (e.target.classList.contains('act-open')) { chrome.tabs.create({ url: post.url }); return; }
  if (e.target.classList.contains('act-draft')) {
    if (!confirm(`Draft a reply to this post?\n\n${moneyLine(CALLS.ruleCheck, 1)}\n· about twice that if the rules force a version without your product\n· written by DeepSeek V4 Pro (Llama 4 Scout on Workers Free, which costs less)\n· then checked against the subreddit's rules; if they restrict promotion, you also get a version without your product`)) return;
    e.target.disabled = true; e.target.textContent = 'Drafting…';
    const r = await chrome.runtime.sendMessage({ type: 'DRAFT', id });
    if (r && !r.ok) { e.target.disabled = false; e.target.textContent = 'Retry'; alert(r.error); return; }
    await tick(true);
    return;
  }
  const d = (s.drafts || {})[id];
  if (!d) return;
  if (e.target.classList.contains('act-copy-promo')) {
    await navigator.clipboard.writeText(d.promoText);
    await markDone(id, post.title, post.sub);
    flash(e.target);
    return;
  }
  if (e.target.classList.contains('act-copy')) {
    await navigator.clipboard.writeText(d.text);
    await markDone(id, post.title, post.sub);   // copied = you're probably about to reply
    flash(e.target);
  }
});

// ── replied list export / import
$('exportReplied').addEventListener('click', async () => {
  const blob = new Blob([exportReplied(await getDone())], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `reddit-lead-finder-replied-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
$('importReplied').addEventListener('click', () => $('repliedFile').click());
$('repliedFile').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const { merged, added, already, skipped } = mergeReplied(await getDone(), await f.text());
    await chrome.storage.local.set({ [KEYS.REPLIED]: merged });
    alert(`Added ${plural(added, 'new post')} (${already} already on your list)`
          + `${skipped ? `; skipped ${plural(skipped, 'invalid entry', 'invalid entries')}` : ''}.`);
    await tick(true);
  } catch (err) {
    alert(err.message);
  }
});

// ── polling: redraw only when the background actually wrote new state,
// or a draft you're reading would flicker
let lastStamp = 0;
async function tick(force) {
  const s = await getState();
  if (!force && s.updatedAt === lastStamp) return;
  lastStamp = s.updatedAt || 0;
  repliedMap = await getDone();
  try { render(s); }
  catch (e) {
    lastStamp = 0;
    const box = $('err'), txt = $('errText');
    if (box && txt) { box.hidden = false; txt.textContent = 'The panel failed to render: ' + (e && e.message || e); }
    console.error('[Reddit Lead Finder] render failed', e);
  }
}
checkSetup();
tick(true);
setInterval(() => tick(false), 900);
