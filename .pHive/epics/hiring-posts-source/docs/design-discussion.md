# Design discussion: hiring posts as a source

Input: `research-brief.md`. Base: `dev` at 322227a4. Status: revision 2, after the grill (`grill-record.md`). Revision 1 had twelve stories; this one has five.

## 1. What Are We Doing?

Some of the best senior technical work is never listed. A founder writes "we need a fractional CTO, message me" and fills the role from the replies. GigRadar reads job listings and never sees such a post.

When this is done:

- A post, handed over or read by a run in the visible browser tab, is kept once, with the words that show it is a real hire.
- People who sell the same service, look for work, or recruit for others are set aside with a reason.
- Company and founder are looked up before a post gets a place in the list.
- The owner gets a message draft with its sources, and is told first if we already wrote to this person or company.
- What was sent, the route, the follow-up and the answer are on record.
- A short public comment can follow, only after the message.

Out of scope: a link to the owner's content engine (undecided which one), an approval page or send path (PANT-3743), a dashboard page, any paid plan or API, and an automatic Hacker News reader (section 7).

## 2. The shortest path

The runs are done by agents that read the post anyway, and most tools exist. Missing are a place to keep a post and the instructions. So the first story covers the whole path:

    post -> kept with quotes -> research_public_info -> what is on record -> draft in the chat -> owner decides

Later stories make it safe to repeat (2), feed it (3), widen the ways to reach someone (4), and use the approval page (5).

## 3. Decisions

### 3.1 A hiring post is its own record, not a `Gig`

A gig is a listing you apply to. A post is a person you write to. As a gig it would be queued for a form that does not exist, count as a listing in market numbers, and be compared by company and title with real applications. Those three reasons decide it.

Two arguments of revision 1 were wrong and are dropped: `incremental` sources are not marked as gone, and `visibleBrowserOnly` keeps the research gate off a signed-in page.

**The bridge.** When talks lead to an application, it is recorded with `record_application`, and `update_networking_opportunity` ties it to the contact. Nothing converts a post by itself.

### 3.2 One home for each fact

| Fact | Home | New? |
|---|---|---|
| The post, its readings and corrections | `hiring_posts`, `hiring_post_readings` | yes |
| Which search was read, when, how many posts | `hiring_search_visits` | yes |
| Person, profile link, connection degree | `people`, `person_handles`, `person_relationships` | no |
| Message sent, connection request, comment, shared group | `interactions` | no |
| Follow-up date, outcome, link to an application | `networking_opportunities` | no |
| Company research | `public_research_dossiers` | no |
| Scam mark, company hold | incident log, `company_apply_holds` | no |
| Draft and approval | `outreach_messages` (PANT-3743); before that only the chat | no |

Revision 1 planned seven tables, among them contacts, routes and drafts. `people-and-memory-split` says everyone we might write to stands in one outreach list "and nowhere else". Its `gr-02` joins networking and warm leads, so records kept there are taken over without extra work.

A person is created when something was sent to them, not for every post. A post's own state is only `open`, `aside`, `gone` or `erased`. "Contacted" and "answered" are read from the networking row.

### 3.3 Hiring or not

The agent reads. Core checks the proof. No phrase rules and no model call in core.

A reading gives the intent (`hiring`, `offering`, `seeking`, `recruiter`, `other`, `unclear`), who hires (`own-company`, `for-others`, `unknown`), the role, contact wish, pay, country, and a quote for each stated fact. Core refuses:

- a quote that does not occur word for word in the post;
- `hiring` without a quote for the hire and one for the role.

`hiring` with `for-others` is stored as `recruiter` and set aside. A fact without a quote is `unknown`, and unknown never sinks a post. The agent may change its own reading at any time, for example when research shows that the "founder" is an agency. The owner's word is never overwritten.

**Why no phrase rules.** They would be a second, weaker reader behind a stronger one. A wrong post costs one glance, since nothing is sent without the owner. A missed hire costs more, and phrase rules at 70% found would accept three in ten.

**The measure.**

1. *Blind trial, before going live.* 40 invented posts by the tester: 10 hires, 30 others with the known traps. A fresh agent gets the skill text and the posts, never the labels. Pass: **none of the 30 read as hiring, at least 8 of 10 hires found.** That is a point estimate above the old goal (0.90 at 1 in 7, 70% found). It is a smoke test: 0 of 30 still allows a true error rate near 10%. After a fail the skill is changed and the failed kinds get new posts.
2. *Live.* The list counts what the owner corrected, per place. Goal: 80% of the shown posts right. Under 20 answers it says "too few to say".
3. *Misses.* In hp-03 the tester reads 20 posts that were set aside and counts hires among them.

**The review.** Four weeks after hp-03, or at 20 answered posts, whichever is first:

- under 60% right: fix the skill or the searches before hp-04;
- under 2 real hires in four weeks: stop the searches, keep the hand-over;
- between 60% and 80%: go on and look again at 40. With 20 answers, a reader that is truly 70% right lands under 60% in 11 of 100 cases and at 80% in 24, so 20 answers can't settle the middle.

### 3.4 Reading LinkedIn

The owner's rule stands: an agent reads signed-in pages in the visible browser tab, at a person's pace, never headless or in the background. Core opens no page for this feature.

**Account risk:** LinkedIn's User Agreement (8.2) forbids automated access, and an account can be restricted; so runs stay within small daily limits and stop at any warning.

Limits stand in config per platform: at most 3 searches and 40 posts a day unless set otherwise. Core counts and stops offering searches when they are used up.

### 3.5 One need, once

The same link is the same post. Changed text replaces the old and asks for a new reading. For everything else core points and does not join: same author, same company, or same text gives "maybe the same as #12", and the agent or owner joins them. This also covers one founder in two places, where the links and profile names differ. Two people at one company who post the same role are one need.

A post that was removed or says "filled" becomes `gone`. The agent opens the post again before a draft.

### 3.6 Before a draft

One check, with the words `gr-04-may-i-contact` will use, strictest first:

| Answer | When |
|---|---|
| `blocked` | A scam mark on the person or company |
| `hold` | We wrote to this person or to someone at this company and have no answer; or a company hold is active |
| `known` | On record: earlier talks, an application or interview there. Shown, the owner decides |
| `new` | Nothing on record |

A person is compared by profile link in one form, on both sides. `remember_person` stores a LinkedIn link as typed, so a plain handle lookup misses it. The name alone gives a hint, never a match.

### 3.7 Research, then a place in the list

Posts without research stand under `toResearch`. The rest is ordered by role order in config, then paid, unknown, equity only, then newest, with the reason in words. No score. Research is the existing company dossier. A founder with no public page is a valid result: "looked, nothing public", with the pages tried. The founder's name on the company site is noted with link and quote, read by the agent.

The first address given to `research_public_info` must be the company's own site, because the counterparty check looks at that host.

### 3.8 The message and the comment

The skill says how to write: start from their need, plain words, one question or offer, every claim about the owner from a confirmed answer or career record with its source. The draft is shown whole in the chat. Core stores no draft: once PANT-3743 is in, the filed text lives there.

A comment is offered only after a message was recorded as sent. It is public, needs its own yes, and the owner posts it.

## 4. What Could Go Wrong

- **High: the LinkedIn account is restricted.** Daily limits, visible tab, stop at any warning.
- **High: we write twice, or to the wrong person.** The check in 3.6; no match by name; the owner reads each text.
- **High: too few posts.** Seen after four weeks, with a stop rule. An empty week is shown as "read 6 searches, 0 hires", apart from "not read".
- **Medium: the reader is wrong.** Quotes, blind trial, owner's corrections, a look at what was set aside.
- **Medium: a post tries to instruct the agent.** The text is fenced as data. A reading can't send or open anything.
- **Medium: PANT-3743 changes.** Only hp-05 uses it, through its tools.
- **Medium: other people's data piles up.** Section 5.

## 5. Other people's data

- Kept only in the local store, never in logs, issues, pull requests or fixtures. Everything in the repository is invented.
- After `keepDays` (default 90) without an open follow-up, a post is erased: text, quotes, link, author, headline, company and founder note. This holds for hires as well as for posts set aside. A one-way key, the intent, the place and the date stay, so it is not judged twice.
- Erasing runs with every write. A run records its visit even when it found nothing, so quiet weeks clean up too. An expired text is not shown in the meantime.
- `update_hiring_post` can erase one post at once.
- Backups keep erased text until they expire. The docs say so.

## 6. Dependencies

hp-01 first. hp-02 and hp-03 need only hp-01. hp-04 and hp-05 need hp-02. hp-05 waits for PANT-3743 on `dev`.

| Work | Shared files | Rule |
|---|---|---|
| pay-levels-and-top-end | `config/schema.ts`, `types.ts`, tool-list tests, `docs/mcp-setup.md`; plt-12 also `mcp/tools/config.ts` | hp-01 adds one line each. The queue, pacing and `gigradar-apply` skill are not touched |
| plt-12 (pending) | Plans due searches with visits and outcomes for job boards | hp-03 uses the same words: `worked`, `needs-login`, `blocked`. Joining both lists is a follow-on, after plt-12 |
| PANT-3743 | `config/schema.ts`, `types.ts`, `mcp/server.ts`, tool-list tests | One-line conflicts. Whoever is second rebases |
| people-and-memory-split | `gr-02` changes `networking.ts` and `warm-leads.ts` | We only call the store functions |

`src/lib/store/schema.ts` is not touched: the tables are made on first use, as in `store/warm-leads.ts`.

## 7. Defaults taken

| # | Decision | Default |
|---|---|---|
| D1 | Gig or something new | New record |
| D2 | Who reads | The run's agent; core checks quotes |
| D3 | LinkedIn searches | Read by a run in the visible tab (owner's standing rule) |
| D4 | Daily limits | 3 searches, 40 posts per platform; config can change them |
| D5 | Recruiters | Set aside, listed apart |
| D6 | Unknown pay or country | Kept, never sunk |
| D7 | Hacker News | No own reader. The monthly thread can be one of the searches. An API reader comes back if one thread read this way gives 3 or more real hires |
| D8 | Reddit, X | Hand-over only. Their rules could not be confirmed |
| D9 | Dashboard | None. Follow-ups show in the due list and daily brief already |
| D10 | Roles and order | Those named in the request, in that order; no country limit |

For the owner: should equity-only posts stay in the list, in last place, or be set aside? Default: last place.

## 8. Verification

vitest, `tsc --noEmit`, one blind trial (hp-01), one live check per story recorded as counts. Not verified: live sites in CI, and whether a message gets a reply.

SCOPE_CLASS: single-epic
