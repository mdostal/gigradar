# GigRadar

**A free job and contract finder that runs on your own computer.** It checks listings against your rules, spots reposts and signs of a scam, and tracks every application. Use it from Claude or another AI agent, or from a local page in your browser.

<img src="docs/assets/readme-listing-check.webp" width="300" align="right" alt="A GigRadar listing page with made-up data: a Fractional CTO role marked Scam risk and delisted, rejected because it is on-site only, with a pass or fail line for each rule">

- **Says why.** Every listing gets a pass or fail for each of your rules: pay, hours, remote, role, contract type. Nothing disappears without a reason.
- **Helps you avoid dead ends.** Ask it to link reposts of the same role, or to check a company or recruiter for warning signs such as a very young domain or a link that goes somewhere else. It remembers scams you marked, even when the name is respelled with look-alike letters.
- **Remembers everything you sent.** Applications, replies, interviews and deadlines in one place, from your mail and the job sites. A queued application is never sent twice by accident.
- **Drafts from what you have really done.** Each claim in a draft is matched to your own record. What it can't match, it marks for you to check.
- **Yours.** There is no account with us, and your data is stored on your machine. AI features send what they need to the AI service you choose. Nothing goes to an employer until you turn that on.

Works for full-time, contract and fractional work. Flags are warnings to check, not verdicts.

*The picture uses made-up data.*

<br clear="right">

## Install

You need [Node.js](https://nodejs.org) 22.12 or newer.

```
git clone https://github.com/mdostal/gigradar.git
cd gigradar
npm install
npm run dev
```

**Try it with made-up listings first:** after install, run `npm run demo`.
It opens a filled, read-only sample board with match reasons, a repost and a
scam warning. No config or key is needed, sending is unavailable, and every run
uses its own temporary data folder without loading your real data. This offline
preview does not scan or draft. See [the demo guide](demo/README.md).

A local page comes up at **http://gigradar.localhost**, on your machine only. The system picks a free port, so GigRadar never fights another app for one. The terminal prints the address to open, including the direct one (`http://127.0.0.1:<port>`) that always works. On Linux the name carries a port (`http://gigradar.localhost:47080`) until port 80 is allowed once. See ["The local address"](docs/ARCHITECTURE.md#the-local-address), which also covers upgrading from an install that used port 3000.

**Mac app:** there is also a [`.dmg`](https://github.com/mdostal/gigradar/releases/latest). It is an older build than the source above, so it has fewer features.

The `.dmg` is currently **unsigned** — there's no Apple Developer ID certificate behind it yet (real notarized signing is on the roadmap; see `docs/ARCHITECTURE.md`). macOS Gatekeeper will block the first launch with an "unidentified developer" warning. That's Gatekeeper flagging an unsigned app, **not** a corrupted download. Fix it with one command after installing, then launch normally:

```
xattr -cr /Applications/gigradar.app
```

**Native desktop window instead of a browser tab:** `npm run electron` runs the exact same app inside Electron (spawns the same server as a child process — server code never runs inside Electron's own process). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)'s "Two runtime modes" section for the details, and the roadmap entry for a fully packaged, auto-updating `.app`/`.dmg` (Tauri) beyond the unsigned build above.

**What you need to bring:** your rules, and a one-time sign-in for each job site that requires one. Drafts, job-alert emails and sites without a built-in connector also need AI access: your Claude Code login, or your own Anthropic, OpenAI or Google key. Matching does not.

## How it works

```
your sources ──fetch──▶ normalize to Gig ──gate()──▶ pass? ──rank──▶ shortlist
   (plugins)                                  │                          │
                                              └── reasons ──▶ "why rejected"   └── assisted apply (you approve)
```

1. **Sources** — each enabled site/board is a `Source` plugin that fetches and normalizes listings (real per-listing URLs only, never a search page).
2. **Gate** — a pure, deterministic, *explainable* GO/NO-GO: rate floor, hours cap (a higher rate unlocks more hours), fresh-stage, no contract-to-hire, role/skill fit. Every gig gets a pass/fail **with a reason per rule** — nothing is silently dropped.
3. **Rank** — passers sorted by rate / hours / freshness / fit.
4. **Assisted apply** — stages a per-gig application draft keyed to your profile for **your review**. It does not blast auto-submissions.
5. **Schedule** — runs on a cron; each run is logged and observable.

## The one principle

**The core is generic. Your implementation is config + plugins *around* it — never a fork of the core.**

- **Core OSS (this repo):** the plugin framework for adding sites, the auth/login handling, the explainable match/gate engine, and the find→interact pipeline. Knows nothing about any one user.
- **Your layer (outside the core):** your profile, your criteria, the sources you enable, your session handling, and any *private* source adapters or apply logic you wire in. The core pulls these in through the plugin contract — you never touch core code to add a site or change your rules.

That separation is what makes it a real OSS tool: anyone can add a source and set their own needs without forking; you can point it at your own private implementations (e.g. an existing scraper) as plugins.

## Configure

Day to day you run GigRadar by asking an AI agent: Claude Code, Claude Desktop, [T3 Code](docs/t3-integration.md) (a free desktop app for coding agents) or any other client that can use MCP tools. Through its MCP server, your profile, searches, schedule and submit policy are saved with `save_config_section` and `set_submit_policy`, and `config.example.json`/`.env.example` at the repo root show the underlying shape. The local page at `/` keeps what has to work offline or must not pass through a model: connections, sources, the LLM key, automation and the apply profile. You set:

- **Your profile & needs** — roles, skills, rate/hours thresholds (see `Needs`/`EngagementProfile` below), remote-only, etc.
- **Sources** — pick from the built-in adapter presets (LinkedIn, GoFractional, A.Team, Wellfound, Braintrust, Axial Search, plus custom-source presets such as Indeed, Greenhouse and BTG) or add your own via a source URL + an LLM-driven extraction recipe (no code required).
- **Credentials — BYOK.** gigradar never ships or proxies any API key on your behalf. LLM-driven features (custom-source extraction, job-alert emails, assisted-apply drafting) use your Claude Code login or your own Anthropic, OpenAI or Google key, set on the local page; profile-assist needs an Anthropic key; browser-session sources need a one-time guided login (`Capture Login`) so gigradar can replay your own authenticated session. Google-account sources (e.g. Gmail digest ingestion) need your own OAuth client — see [`docs/gmail-oauth-setup.md`](docs/gmail-oauth-setup.md) for the one-time setup.

**Connect your agent:** `npm run mcp` starts the MCP server. Its tools cover the daily loop: sweep, shortlist, explain a rejection, drafts, the apply queue, the inbox, companies and interviews. [`docs/mcp-setup.md`](docs/mcp-setup.md) has settings to copy for Claude Code, Claude Desktop and T3 Code.

[Layered memory](docs/PANT-2984.md) covers standalone Markdown notes, optional Mnemosyne sync, Cardea intake search and offline retrieval comparisons.

## Add a source (the whole extension story)

```ts
import { registerSource } from "@/lib/sources/source";
export const mySource: Source = {
  id: "my-board", label: "My Board", auth: "browser-session",
  async fetch(cfg, profile) { /* return normalized Gig[] with real urls */ },
};
registerSource(mySource);
```

Set your rules — either from a thread (`save_config_section`), or directly in your own config.json (kept outside the repo, gitignored):

```ts
const needs: Needs = {
  engagementProfiles: [
    { id: "fractional-contract", label: "Fractional/contract", types: ["contract", "fractional"],
      minRate: 175, highRate: 250, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" },
  ],
  freshStageOnly: true, remoteOnly: true,
};
```

## Scheduled application queue

To enable unattended application queue draining, set `apply.dailyDrainTime` in your config JSON to a local time such as `"07:15"` and restart `npm run scheduler`. The job runs once per date in `profile.timezone`, at the first scheduler tick at or after the configured time. It runs independently of the scan schedule. Omit the setting to disable it. Install Chromium with `npx playwright install chromium` on the scheduler host.

The MCP tool `list_application_due` shows application deadlines, replies needed and applications awaiting a response. The scheduler sends a desktop summary at 09:00 in `profile.timezone` when there is something due within 48 hours, overdue, awaiting a reply or gone quiet. Set `applicationDue` in config.json to override the defaults:

```json
{
  "applicationDue": {
    "nudgeAfterDays": 7,
    "ghostAfterDays": 30,
    "closeWhenPostingCloses": false
  }
}
```

Set either day threshold to zero to turn that rule off. By default a posting that closes after you applied does not change the application's stage; set `closeWhenPostingCloses` to `true` to mark such applications expired (once per closure: if something later moves the application back, it stays). Deadline extraction uses labelled timestamps with an explicit offset, UTC or GMT. Mail can also specify a duration such as “complete the assessment within 48 hours”, measured from the message time.

### Today, per line of work

Each config group is a line of work with its own daily brief (MCP tool `get_daily_brief`): the 10 best new opportunities (ranked by posted pay, fit and closing date), the actions waiting on you (questions to answer, captchas, interviews, follow-ups due, deadlines) and what happened since yesterday (sent, replies, rejections). `npm run scheduler` builds the top list overnight and refreshes it at 06:00, 12:00 and 18:00 in `profile.timezone`; actions and activity are always read live. Defaults, all optional in config.json:

```json
{
  "dailyBrief": {
    "size": 10,
    "refreshesPerDay": 4,
    "weights": { "pay": 0.4, "fit": 0.4, "closing": 0.2 },
    "closingWindowDays": 14,
    "carryOverDays": 7
  }
}
```

`refreshesPerDay` is 1 to 4. A closing date is used only where the source states one. When a line has fewer than `size` new gigs since yesterday, still-new gigs from the last `carryOverDays` days fill the list, marked with the day they were first seen.


The drain uses the existing submit policy and rolling 24-hour platform limits. Policy-blocked items stay queued for a later day. The kill switch takes effect before the next item and is checked again just before submitting. Each run publishes its summary in Issues and in the daily notification summary.

## Status

`v0.59.0` is the latest release ([releases](https://github.com/mdostal/gigradar/releases)); `dev` carries the unreleased changes listed in [`CHANGELOG.md`](CHANGELOG.md). What ships today:

- **Sources:** LinkedIn, GoFractional, A.Team, Wellfound, Braintrust, Built In, FractionalJobs, Fractionus, FractionalFinders, Axial Search, LLM-driven custom sources (with ready-made presets for Indeed, Greenhouse, Ashby, Catalant, Gun.io, BTG and others), and Gmail digest ingestion. Saved logins for GoFractional, A.Team and Wellfound are kept alive by the scheduler.
- **Matching:** the explainable gate (every rule's pass/fail reason, from `explain_gate` and the Gig detail MCP App), per-group tiering and scoring, rate-aware match bands (in/near/out of band), rule-based rank buckets with an opt-in AI overlay, and an opt-in AI-verification pass for keyword false positives.
- **App:** T3 Code threads over the MCP server for the daily loop, plus one local fallback page (connections, issues, automation, the LLM key, approved drafts and a read-only gig list) that runs offline in the browser, in Electron, or as the packaged macOS app with auto-update.
- **Apply:** assisted-apply drafting with resume management and profile-assist. Whether gigradar submits is your setting (`submitPolicy`: `manual`, `on-approval`, `graduated` or `auto`, with a kill switch, daily cap and dry run). Nothing is submitted automatically until you configure it.
- **Integrations:** an MCP server (tools covering the dashboard loop, the apply queue and the submit policy, plus Shortlist, Gig detail and Draft review MCP Apps that render in T3 Code threads, [`docs/mcp-setup.md`](docs/mcp-setup.md)), and a Pantheon adapter that can start runs, read the explained shortlist and stage (never submit) drafts ([`docs/pantheon-adapter.md`](docs/pantheon-adapter.md)).
- **Scheduler:** cron-driven scans with per-source backoff.
- **Notifications:** a popup only for what you must do or want to know now (a reply, an interview, a call about to start, an application that needs your answer, a board that signed you out), and one daily summary for the rest. Choose per kind, quiet hours and a daily maximum in Settings > Notifications.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full design and build-out roadmap. Project site: [mdostal.github.io/gigradar](https://mdostal.github.io/gigradar/). More docs are in [`docs/`](docs/).

## Support this project

Free and open source, always. A few ways to help — or just say hi:

- **Use it, star it, file an issue.** Honestly the best support an open-source project can get. → [this project](https://github.com/mdostal/gigradar)
- **Hire me.** I do fractional-CTO and consulting work — fixing and scaling tech stacks. → [mdostal.com/contact](https://mdostal.com/contact)
- **[Buy me a coffee](https://www.buymeacoffee.com/mdostal)** if it saved you time.
- **More tools like this** → [tools.mdostal.com](https://tools.mdostal.com)
- **Life outside the terminal** → [life.mdostal.com](https://life.mdostal.com)
- **What we're building at Firefly Events** — event discovery, 8,000+ events/day from 7+ sources → [ff.events](https://ff.events)

Always up for a conversation if any of it's useful to you.

## License

MIT © 2026 Mathew Dostal
