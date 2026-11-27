# Reddit Lead Finder: find customers on Reddit

**A Chrome extension that finds Reddit posts from people stuck on the problem your product solves, and drafts a reply when you ask for one. You edit and post it yourself.**

[中文说明](README.zh-CN.md) · MIT · Chrome (Manifest V3) · runs on your own Cloudflare Workers AI account · by [Balance Zhao](https://x.com/balance0014)

If you search Reddit for the words on your landing page, you mostly find competitors and people discussing your category. The people who'd buy often don't know the category exists. They post things like "how do I stop customers canceling after the trial" or "can't get my first 10 users".

Reddit Lead Finder starts from the problem your site describes and searches for that instead. Out of the box it searches 8 startup subreddits (r/SaaS, r/Entrepreneur, r/indiehackers and five more); to search others, see [Searching other subreddits](#searching-other-subreddits).

## How it works

1. **Reads the page you enter** and writes down what the product does, who buys it, and the problems those buyers have before they find you. It also names who your audience could be mistaken for ("builders" can mean construction workers), so the next step stays away from them.
2. **Writes keywords in the buyers' words**, 2-5 words each, because every word has to appear in a post's title. Keywords aimed at the wrong audience are dropped before any searching: first any keyword containing a whole word from the "not:" part of the Audience line (unless the product description uses that word too), then a model check that also sees the product and its problems. If the model check fails or its answer looks broken, only the word-match filter runs, and the panel says so.
3. **Samples each keyword in r/SaaS** and shows up to two real post titles next to it, so you can see whether real people phrase it that way. The top 3 are checked for you; you pick the keywords worth searching.
4. **Searches post titles in those 8 subreddits**, skipping posts older than 180 days, and screens posts as they arrive. Only the first 300 posts found are screened; later ones are counted, not screened. Subreddits are searched in list order, so on a busy run the first ones fill the 300. Screening asks one question: is the author asking for help with this problem right now, or telling people about something they did? Matches appear while the search is still running.
5. **Drafts a reply** when you ask for one. The draft is prompted to answer the question first and mention your product at most once, near the end. Then it's checked against the subreddit's rules. A few clear-cut wordings ("no self-promotion outside the weekly thread") are caught in code; the rest is a model call that has to quote the rule it used. If the check finds a ban, or promotion confined to a set thread or day, you also get a version that doesn't mention your product, with the rule quoted so you can check the call.

Posts from the last day rank first, then the last three days, then the last week, then older ones. Within each band, threads with 1 to 15 comments rank above empty or crowded ones. Arctic Shift stores 0 comments and 1 point for a post until it refreshes it, about 36 hours after posting. Until then the panel shows "no counts yet" and comments don't affect the order. After that, the count is the one from the refresh, not today's.

## What it doesn't do

- It never logs in to Reddit, posts or votes. The only Reddit pages it opens are the posts you click.
- It doesn't scrape Reddit. Search goes through [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift), a free Reddit archive API that one developer runs, with no uptime guarantee. Requests go one at a time with a pause between them. On HTTP 429 a search waits the number of seconds Arctic Shift sends in `X-RateLimit-Reset` (at most 3 minutes, up to 3 times) before retrying.
- It doesn't send your data anywhere else. See [Privacy](#privacy).

## Install

1. Download this repository (Code → Download ZIP) and unzip it, or `git clone` it.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `extension` folder.
4. The settings page opens. Add your Cloudflare account ID and a Workers AI API token:
   - **Account ID**: the 32-character hex ID in your dashboard URL, `dash.cloudflare.com/<account ID>/…`.
   - **API token**: Workers AI → Use REST API → Create a Workers AI API Token (or a custom token under My Profile → API Tokens with the Workers AI Read and Workers AI Edit permissions). Don't use your Global API Key.
   - Optional: a language to translate posts and drafts into, named in English, e.g. Spanish or Simplified Chinese.
   - **Test connection** tells you which drafting model your account can use.
5. Click the puzzle-piece icon in Chrome's toolbar, pin Reddit Lead Finder, then click its icon. The side panel opens; enter your product's domain and press **Start**.

In my tests, reading a product site and sampling its keywords took 2:40 for one site (14 keywords) and 2:54 for another (15). A search for 3 keywords took 5:45, about 2 minutes a keyword, and found 12 posts. In these runs about half of the Arctic Shift lookups failed (7 of 14 and 10 of 15 samples, 12 of 24 search lookups), so treat the times as rough and expect gaps. Picks are capped at 8 because a run is stopped after 25 minutes. You can close the panel while it runs, and Stop keeps whatever was found.

### Searching other subreddits

Edit `DEFAULT_SUBS` and `PROBE.SAMPLE_SUBS` in `extension/config.js`. Only the first 8 entries of `DEFAULT_SUBS` are searched (`LIMITS.SUBS_TO_SEARCH` sets how many). Reload the extension on `chrome://extensions` after editing.

## What it costs

Searching is free (Arctic Shift). The model calls run on your Cloudflare account, and Workers AI bills in neurons. Every account gets 10,000 neurons a day free, on Workers Free and Workers Paid alike. Past that, Workers Paid charges $0.011 per 1,000 neurons; on Workers Free, model calls fail until the allowance resets at 00:00 UTC.

Drafting uses DeepSeek V4 Pro and Kimi K2.6, which need Workers Paid. On Workers Free, drafts fall back to Llama 4 Scout, which writes plainer replies. The extension calls the Workers AI REST API directly, not through AI Gateway.

The panel shows an estimate before each step that uses the model, not counting translation or the no-product rewrite. Your Cloudflare dashboard has the real numbers.

| Step | Model | Roughly, in neurons |
| --- | --- | --- |
| Read the site, write keywords | Llama 4 Scout | about 150 (estimate) |
| Screen one post | Llama 4 Scout | 15 (measured: 14.83), so 300 posts ≈ 4,400 |
| Draft one reply | DeepSeek V4 Pro, falling back to Kimi K2.6, then Llama 4 Scout | about 320 on DeepSeek (measured); about 640 if the rules force a no-product rewrite (2 × 320, estimate) |
| Check a draft against the rules | Llama 4 Scout | 0 when the rule is caught in code or the rules can't be fetched; otherwise up to about 45 for rules cut at 3,500 characters (estimate) |
| Translate (optional) | Llama 4 Scout | a few per title; each draft adds two translations, the draft and the post body (not measured) |

So the free allowance covers about two full runs a day (300 posts screened in each), before drafts and translation. Model IDs live in `extension/config.js` if you want to swap them. The draft dialog in the panel and the settings page name the models in plain text, so update those too.

## Privacy

What leaves your browser:

- The page you enter is fetched directly from that site. If you leave off the TLD, it tries .com, .io, .ai, .co, .app, .dev and .net in turn.
- Keywords and subreddit names go to Arctic Shift, which also supplies each subreddit's rules text.
- From that page, the title, the meta description and og:description, the first two `<h1>` headings and the first 900 characters of text go to Cloudflare Workers AI under your account, along with post titles and bodies, subreddit rules and drafts.

Your Cloudflare account ID and token are kept in this browser's extension storage and sent only to `api.cloudflare.com`. There's no backend, and it collects no usage data.

The extension asks for access to all `https://` sites so it can fetch the page you enter, whatever its domain.

## Limits

- **Pages that fill in their text with JavaScript** give it only the title, the meta description and any `<h1>` in the HTML; if that comes to almost nothing, you get an error. Point it at a page whose text is in the HTML the server sends, such as `/about`.
- **Title search only.** A post titled "help" with the real question in the body won't be found. Arctic Shift's API docs also say title search isn't supported on very active subreddits, which may be why about half the lookups failed in my tests.
- **Drafts see only the title and the first 400 characters of the post** (screening sees 200). Open the post before you edit the draft.
- **Arctic Shift is an archive**, so the newest posts can be missing, and it sometimes rejects or rate-limits requests. A keyword whose sample failed says so instead of "nobody in the sample says this", and failed lookups during the search are counted in the progress line.
- **The rules check reads the subreddit's sidebar text** (Arctic Shift's copy), which is not always where the rules are and can be out of date. When the rules can't be fetched it says so. Read the rules yourself before posting; the check can be wrong.
- **The models make mistakes.** The audience check can drop good keywords too. The panel lists what it dropped, but you can't add those back. The screening lets some self-promotion through and drops some real questions. Drafts are checked for a few stock invented-experience phrases ("when we built…", "we hit the same…") and [bracketed] placeholders. The check is narrow; read and edit every draft. Post as yourself, and only where the product fits the question.
- **The interface is English only.** Set a language in Settings to see matched titles, drafts and (once you draft) the start of the post body in that language too.

## Your replied list

When you copy a draft, the post goes on a replied list so the next run marks it and you don't answer the same post twice. Reset clears a finished run, not this list; stop a run before resetting it. Use **Export replied list** in the panel footer to back it up or move it to another browser, and **Import replied list** to merge it back.

## Development

```bash
npm test
```

The tests run offline on Node 20 or later, with no dependencies and no browser: `fetch` is stubbed. They cover URL guessing, the audience filter, the Arctic Shift error handling (too heavy, rate-limited, failed), answers with a second "revised" JSON, the rules check, the draft checks and the replied-list import.

Code layout:

```text
extension/
  config.js      models, rate limits, subreddits, cost figures
  lib.js         site fetch, keywords, search, screening, drafts, rules check
  background.js  runs the stages and keeps state in chrome.storage.local
  panel.*        the side panel
  options.*      settings
  replied.js     replied-list export and import
test/            node --test, offline
```

Issues and pull requests are welcome. If the screening lets through a post it shouldn't, paste the title in an issue.

## FAQ

**How do I find customers on Reddit?**  
Search for the problem your buyers describe, in their words, not for your product category. People who'd buy often don't know the category exists; they post things like "can't get my first 10 users". The extension reads your landing page, writes keywords in the buyers' words, shows real post titles for each so you can check them, and lists the posts where someone is asking for help right now.

**Is it a GummySearch alternative?**  
For one part of it. GummySearch, a hosted Reddit audience research tool, stopped taking signups on November 30, 2025 and announced it would shut down on December 1, 2026, after it couldn't reach an agreement under Reddit's Data API policies ([its notice](https://gummysearch.com/final-chapter/)). Reddit Lead Finder covers the "find posts from people with this problem" part. It has no audience analytics, saved audiences or alerts, and it searches through the [Arctic Shift](https://github.com/ArthurHeitmann/arctic_shift) archive, not Reddit's API.

**Does it post or reply on Reddit for me?**  
No. It never logs in to Reddit, posts or votes. It drafts a reply when you ask for one, checks it against the subreddit's rules, and you edit and post it yourself.

**Is it free?**  
Searching is free. Screening posts and drafting replies run on your own Cloudflare Workers AI account, whose free 10,000 neurons a day cover about two full runs (300 posts screened each), before drafts and translation. See [What it costs](#what-it-costs).

**Can it search subreddits outside startups and SaaS?**  
Yes. It searches 8 startup subreddits by default; edit the list as described in [Searching other subreddits](#searching-other-subreddits).

## License

MIT

---

<!-- more-from:start -->
## More from Balance Zhao

Open-source tools by [Balance Zhao](https://github.com/Balance0014), an AI and crypto creator who researches post-quantum blockchains. New tools are posted on [X @balance0014](https://x.com/balance0014).

- **Crypto research:** [Post-quantum blockchain map](https://github.com/Balance0014/post-quantum-blockchains) · [Rug-pull and honeypot checker bot for Telegram](https://github.com/Balance0014/telegram-rug-checker) · [Bitcoin and economic cycle dashboard](https://github.com/Balance0014/cycle-board-public)
- **Claude Code and AI agents:** [Claude Code Stop hook that checks "done" claims](https://github.com/Balance0014/claude-code-claim-check) · [Claude Code token usage report and /clear reminder](https://github.com/Balance0014/claude-code-when-to-clear) · [One-person AI company playbook](https://github.com/Balance0014/one-person-ai-company)
- **AI video and content:** [Explainer video skill for coding agents](https://github.com/Balance0014/source-to-explainer-video) · [AI pet video storyboard skill](https://github.com/Balance0014/ai-pet-short-video-director) · [Translate English videos to Chinese subtitles](https://github.com/Balance0014/video-translation-x-post) · [Trending GitHub projects to X posts](https://github.com/Balance0014/github-to-x-posts)
- **Finding users:** **Reddit lead finder Chrome extension** (this repo)
<!-- more-from:end -->
