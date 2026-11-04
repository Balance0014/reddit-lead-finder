import { KEYS, MODELS } from './config.js';
import { setCredentials, callModel } from './lib.js';

const $ = (id) => document.getElementById(id);
const FIELDS = ['accountId', 'apiToken', 'translateTo'];

function read() {
  return Object.fromEntries(FIELDS.map(f => [f, $(f).value.trim()]));
}
function say(text, ok = true) {
  $('saved').style.color = ok ? 'var(--green)' : 'var(--red)';
  $('saved').textContent = text;
}

(async () => {
  const s = (await chrome.storage.local.get(KEYS.SETTINGS))[KEYS.SETTINGS] || {};
  for (const f of FIELDS) $(f).value = s[f] || '';
})();

$('save').addEventListener('click', async () => {
  const v = read();
  if (v.accountId && !/^[0-9a-f]{32}$/i.test(v.accountId)) { say('An account ID is 32 hex characters.', false); return; }
  await chrome.storage.local.set({ [KEYS.SETTINGS]: v });
  say('Saved.');
});

// Tries the screening model first, then the drafting models: on Workers Free the drafting
// models aren't available, and drafts fall back to the screening model.
$('test').addEventListener('click', async () => {
  const v = read();
  setCredentials(v);
  say('Testing…');
  // 300 tokens, not 5: the drafting models reason before they answer, and a tiny limit comes back empty.
  const ping = (m) => callModel(m, 'Reply with the single word OK.', 'ping', { maxTokens: 300 });
  try {
    await ping(MODELS.FAST);
  } catch (e) {
    say(e.message, false);
    return;
  }
  const name = (m) => m.split('/').pop();
  let last = '';
  for (const m of [MODELS.WRITE, MODELS.WRITE_FALLBACK]) {
    try {
      await ping(m);
      say(`Connection works. Drafts will use ${name(m)}.`);
      return;
    } catch (e) { last = e.message; }
  }
  say(`Screening works, but neither drafting model answered (${last}), so drafts will use ${name(MODELS.FAST)}. That's expected on Workers Free, where the drafting models aren't available. On Workers Paid, the error above is the real problem.`);
});
