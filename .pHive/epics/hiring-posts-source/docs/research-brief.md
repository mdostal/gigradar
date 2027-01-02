# Research brief: hiring posts as a source

Triage item: t-045. Code read on `dev` at 322227a4. Outside pages read on 2026-12-28. All example posts in this epic are invented. Corrected after the grill; section 9 lists what was wrong.

## 1. What was asked

Find posts by people who hire for a senior technical role, tell them apart from people who sell, seek or advertise, keep the facts, research company and founder, then draft a message and an optional public comment. Drafts go to the approval route of PANT-3743. In an early sample 1 of 7 posts was a real hire.

## 2. What exists and is reused

| Need | Exists | Where |
|---|---|---|
| Listings from signed-in LinkedIn | Reads job cards only (`/jobs/view/`), never posts | `src/lib/sources/linkedin-feed.ts:9` |
| Source contract | `fetch()` returns `Gig[]`; the runner gates, tiers, levels and delists them | `src/lib/sources/source.ts`, `src/lib/apply/runner.ts:278` |
| Import of a page the browser read | Page extractor, then `runRadar()`; gigs only | `src/lib/apply/runner.ts:204` |
| Config with generic defaults in its own file | `ScamScreenSchema`, one line in the main schema | `src/lib/config/scam-screen.ts`, `config/schema.ts:651` |
| Untrusted text | Strip control characters, cap, fence | `src/lib/board-mcp/untrusted.ts:24,48` |
| People, handles, relationship, timeline | `upsertPerson()`, `linkedinProfileHandle()`, `setRelationshipContext()`, `recordInteraction()` | `src/lib/store/people.ts:356,867,827,516` |
| Warm leads | One row per person **and gig key** (`NOT NULL`); needs the owner's relationship context | `src/lib/store/warm-leads.ts:90,104` |
| Follow-up reminders | `recordNetworkingOpportunity()`; kind `community-post` exists | `src/lib/store/networking.ts:93` |
| Company research | `researchOrganization("company", name, urls)`, SSRF-safe, facts carry their quote; an `extractFacts` hook that nothing in the product passes yet | `src/lib/research/public-info.ts:372,56,226` |
| Counterparty check | Runs inside `researchOrganization()`; `knownScam()` for a name or handle | `src/lib/forensics/counterparty-vet.ts:889`, `screen.ts:10` |
| Clean outgoing text | `verifyOutboundDraft()`, `requireSafeOutbound()` | `src/lib/outbound/sanitize.ts:65,80` |
| Fixture evals with a pass mark in CI | Apply-quality evals; private fixtures folder by environment variable | `src/lib/evals/apply-quality/`, `.github/workflows/ci.yml:54` |
| Skills may name only registered tools | Test over a list of skills | `src/mcp/__tests__/t3-project.test.ts:53` |

`src/lib/scheduling/send.ts` sends mail replies to scheduling requests only. Nothing here uses it.

## 3. Findings that shape the plan

1. **A post does not fit a `Gig`.** A `Gig` is gated on pay, hours and location, gets a tier and a level, enters the apply queue and counts in market numbers. A post has no form and often no pay.
2. **A note limit must not go into `platform_limit_observations`.** `effectivePlatformLimit()` (`src/lib/apply/queue.ts:154`) reads valid day, week and month rows from it. Three notes a month would become three *applications* a month.
3. **An open `community-post` with a URL takes a weekly suggestion slot.** `weeklyNetworkingSuggestions()` (`networking.ts:148`) hands out at most 3 a week and filters on `url IS NOT NULL`. Our follow-up rows leave `url` empty, as `recordWarmOutreachSent()` does.
4. **`upsertPerson()` can merge strangers.** A name without a company matches the only person with that name. Post authors need `skipNameMatch` and a handle.
5. **The built-in connection note is too long.** `second-degree-connect` allows 280 characters (`src/lib/people/warm-leads.ts:175`); LinkedIn's help page says 200. Reported, not changed here.
6. **Founder research has no subject kind.** `subject_kind` has a CHECK list (`src/lib/store/research.ts:61`). The founder note stays on the post, with link and quote.
7. **A config key must be known before it is written.** Accept the schema, restart every client, then write.

## 4. The approval route (PANT-3743)

Read at 40334674, committed and not merged, with further uncommitted edits, so names can still change. `fileDraft()` takes channel (`gmail` or `linkedin`), account, recipients, body, why, contact type and the conversation as read. `getOutreach(id).state` goes `filing, waiting, approved, refused, ended, releasing, released, sent, failed, unknown`. LinkedIn stays blocked for agents: the owner presses Send. Comments (`comment.publish`) are a later version. `fileDraft()` looks up a company only through `gigKey`, so a post without a gig is checked for scam marks by person only. `record_outreach_result` stores the result but writes nothing to the person's timeline. We do both ourselves.

It touches `config/schema.ts`, `types.ts`, `store/schema.ts`, `mcp/server.ts`, `scheduling/*`, `docs/mcp-setup.md` and the two tool-list tests.

## 5. Where posts are, and what is allowed

| Place | Free access | What the rules say | In this epic |
|---|---|---|---|
| Hacker News, monthly "Who is hiring?" | Yes, official API, no key | "There is currently no rate limit." [HN API](https://github.com/HackerNews/API), read 2026-12-28. The site's [terms](https://www.ycombinator.com/legal/) forbid scraping, so we use the API and never the pages. | The monthly thread can be a search like any other. No own reader for now |
| LinkedIn posts | Yes, signed in | [User Agreement](https://www.linkedin.com/legal/user-agreement) 8.2, effective 2025-11-03: no software, scripts or robots to scrape or copy the service, no bots or other unauthorized automated access, no copying of others' posts without permission | **A run reads the search in the visible tab**, at a person's pace and within small daily limits, by the owner's standing rule. No reader for posts in core |
| Reddit | Not established | Search results say every Data API use needs prior approval. The [official wiki](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki) and terms refused our reader on 2026-12-28, so this is **not confirmed** | Not automated. The owner can hand over a post |
| X | No free reading | $0.005 per post read, no free tier listed: [X API pricing](https://docs.x.com/x-api/getting-started/pricing), read 2026-12-28. The site terms could not be read; press reports say scraping needs written consent | Not automated. The owner can hand over a post |
| YC co-founder matching | Free, with an account | Profiles are for approved members: [page](https://www.ycombinator.com/cofounder-matching), read 2026-12-28. YC's terms forbid scraping | Left out |
| Indie Hackers | Unknown | The terms page refused our reader on 2026-12-28 | Left out |
| HN full-text search (Algolia) | Works | No terms found on its API page | Left out until terms are found |

"Hand over" means the owner opens the post and gives link and text. Either way we hold a copy of someone's post. It stays private, holds only what is needed to answer, and is erased after a set time.

**HN data, checked 2026-12-28.** The account `whoishiring` posts two threads a month. December 2026: "Who is hiring?" with 318 top-level comments and "Who wants to be hired?" with 1,072. The first is a source; the second is people looking for work and is never read.

**Connection notes.** "You can add a personalized message to up to three connection requests per month", up to 200 characters: [LinkedIn Help](https://www.linkedin.com/help/linkedin/answer/a563153), read 2026-12-28, "last updated 8 months ago". The number goes into config with this link and date, not into code.

## 6. Work in progress that overlaps

| Work | Shared files | How we avoid a clash |
|---|---|---|
| pay-levels-and-top-end | `queue-ranking.ts`, `pacing.ts`, `store/apply-queue.ts`, `config/schema.ts`, `types.ts`, `gigradar-apply` skill | We touch none of the queue files. One line each in schema, types and the config tool, in hp-01 only. plt-12 plans due searches too: hp-03 uses its outcome words |
| PANT-3743 | config, `store/schema.ts`, `server.ts`, tool-list tests, docs | Own tables created on first use, own docs page. Only hp-05 waits for it |
| people-and-memory-split, `gr-02-outreach-list` | Merges networking, suggestions, warm leads and batches into one list | No fifth place: contacts go into networking and the people timeline, which `gr-02` joins |

## 7. Inconsistency risk signals

inconsistency_risk_signals:
- "source": the triage title says "as a source", the code's `Source` returns gigs. This plan does not add a `Source`.
- "post": also an HTTP verb, a job posting, and the owner's own social posts. Always write "hiring post".
- "limit": note limits against application limits.
- "approved": warm leads store a chat approval, PANT-3743 a passkey approval.
- "precision": trial figure against live figure.
- "signed-in pages in the visible browser" (standing rule) against LinkedIn's terms. Settled: the rule holds, with daily limits.

## 8. Validation note

No library is added. Confidence is high for the code and the HN API, medium for PANT-3743 (not merged), low for Reddit and X terms (official pages not readable).

## 9. Corrections from the grill

| Claim in the first version | What the code shows |
|---|---|
| A post as a gig would be marked gone after the next scan | Not for a source with `incremental: true` (`src/lib/apply/runner.ts:643`) |
| The research gate would open the signed-in page | Not with `visibleBrowserOnly` (`src/lib/research/public-info.ts`, `researchEmployerAndGig()`) |
| Posts would show nowhere the owner looks | Follow-ups in networking show in `listApplicationDue()` and the daily brief (`src/lib/store/application-due.ts:205`, `src/lib/daily/actions.ts:232`) |
| A handle identifies the person | `normalizeHandle()` only trims and lower-cases (`src/lib/store/people.ts:212`). `remember_person` stores a LinkedIn link as typed; only `recordNetworkConnection()` brings it to one form |
| A networking row can point to a gig | Only to a recorded application (`src/lib/store/networking.ts:54`) |
| GigRadar never opens LinkedIn | True for posts only. `linkedin.ts` and `linkedin-feed.ts` read job pages by themselves today |

All file and line references in section 2 were opened and are right.
