# Design discussion: hiring posts as a source

Input: `research-brief.md`. Base: `dev` at 322227a4. Status: draft, **not grilled**. The operator was not available, so section 6 lists each default taken.

## 1. What Are We Doing?

Some of the best senior technical work is never listed. A founder writes "we need a fractional CTO, message me" and fills the role from the replies. GigRadar reads job listings and never sees such a post.

When this is done:

- The owner hands over a post, or GigRadar reads the monthly Hacker News thread, and the answer says whether it is a real hire, with the words that show it.
- People who sell the same service, look for work, or advertise for an agency are set aside, not lost.
- Each need is kept once, with author, link, date, text, how to get in touch, paid or equity only, and country.
- Company and founder are researched before a post gets a place in the list.
- The owner gets a message draft that fits the route: direct, shared group, connection request without a note, or email.
- A short public comment can follow, only after the message went out.
- Replies, talks and applications that come of it are counted.

Out of scope: a link to the owner's content engine. It is an open follow-on, and which one is not decided. Also out: an approval page, a send path or a notice (PANT-3743), a dashboard page, and any paid plan or API.

## 2. What I Found

- Nothing reads posts today. `linkedin-feed` reads job cards only.
- People, timeline, follow-ups, company research, scam checks and outgoing-text checks exist and are reused.
- Warm leads look close but need a gig and the owner's word on how they know the person. A stranger's post has neither.
- Only Hacker News offers free, allowed, automatic reading that we could confirm. LinkedIn's agreement forbids automated access and scraping.
- A monthly note limit stored in the existing limit table would throttle applications.

## 3. My Proposed Approach

### 3.1 The main decision: a hiring post is its own thing, not a `Gig` from a `Source`

A `Gig` is a listing you apply to. A hiring post is a person you write to. If posts became gigs:

| Part | What would go wrong | What we do instead |
|---|---|---|
| Gate | Most posts state no pay, hours or location rule, so they pass on missing data or fail on a word | Own checks: intent, role, country |
| Tier | Founders write loose titles, and "fractional" also matches people who sell | Role phrases from config |
| Levels | No comparable pay, so no level, or "pay not posted" ahead of real listings | No level. Stated pay is shown as written |
| Apply queue | The level filler would queue work that has no form | Never queued, so no reservation, daily target or company slot is used |
| Submit policy | `evaluateAutoFire()` judges a form submission | Not used. A message goes through PANT-3743, which has its own approval and respects the kill switch |
| Research gate | It opens the listing URL, which is a signed-in page | Company research on public pages, by name |
| Delisting | A post missing from the next search would be marked gone | Posts age, they are not delisted |
| Duplicate check | Compares company, title and job link | Own check on post link and text, plus "you already applied to this company" as information |
| Market numbers | Posts would shift pay and source statistics | Kept apart |

**The bridge.** When a post links to a normal listing, or talks lead to a real application, that job is recorded in the normal way (`record_application`, or an existing gig) and linked to the post. From then on it is a gig with all its rules. Nothing converts a post by itself.

Cost of this choice: posts do not show in the shortlist, daily brief or dashboard. The list tool is the only view at first.

### 3.2 Hiring or not

This decides whether the feature is worth anything, so it is story 1.

A pure function reads the text and returns an intent: `hiring`, `offering`, `seeking`, `agency`, `other` or `unclear`. Each answer quotes the words it rests on. Role match is separate. A post is **shown** only when intent is `hiring` and a configured role matches. Everything else is in a list of its own.

- **Order:** seller, seeker and agency signs are looked for first. A hiring sign wins only when none of them is about the author. Conflict means `unclear`. `unclear` is never guessed into `hiring`.
- **Generic language in core, roles in config.** Core ships default English phrases for intent, as `scam-screen.ts` does. The owner can add phrases. Roles have no default.
- **No model call in core.** For an `unclear` post, the agent in the run may give a judgement, with a quote that occurs word for word in the post. It is stored as the agent's. The owner's word always wins and is never overwritten.
- **Post text is data.** It is cleaned, capped and fenced. A verdict only moves a post between lists; it cannot send, open or change anything.

**The measure.** Precision depends on how many posts are real hires, so a mixed fixture file cannot give it directly. The held-out set has 160 invented posts: 40 hires and 120 others (40 selling, 40 seeking, 20 agency, 20 other). With `R` the share of hires found and `F` the share of others wrongly called hires, at 1 real hire in 7:

    precision = R / (R + 6 F)

Pass marks: **precision at least 0.90 and R at least 0.70**. At R = 0.70 that allows one wrong post in 120. A tester writes the held-out set and the developer does not read it. A second set is for development.

**The live measure.** Invented posts prove the rules, not the world. The owner's answers give the real figure, per place. At 20 judged shown posts: at least 80% right is a pass. **Below 60%, work stops after hp-05** and the epic is discussed again before research or messages are built.

### 3.3 Finding posts

1. **Hand-over (hp-01, hp-02).** Link and text from any place. Works on day one, breaks no rule about automation.
2. **Hacker News (hp-05).** The official API, the "Who is hiring?" thread only.
3. **Search list (hp-06).** Configured search links with a rhythm. Each has a reader: `owner` (default) or `visible-browser`. GigRadar shows what is due and records what was looked at. It never opens a page. `visible-browser` lets an agent read the visible tab at a person's pace, with a page cap; it is off until the owner chooses it, knowing the LinkedIn terms.

### 3.4 One need, once

A link is brought to one form. The same link again adds a sighting, not a post. The same text under another link, or the same author with nearly the same text inside 45 days, joins the earlier post. The first author stays the contact. A repost by someone else is marked as such.

### 3.5 Research, then rank

A post without research has no rank; it stands under "to research". Research uses `researchOrganization()` with public pages the agent found. Through the existing hook we add one fact: the author's name stands on the company's own site, with the quote. Ranking is a plain order with reasons, no score: owner-confirmed, role order from config, paid before unknown before equity only, author found on the company site, newest first. A scam mark or a country outside the list sets a post aside, with the reason. Failed research gives a place after researched posts and says so.

### 3.6 Reaching the person

Routes are stored per person with the date seen: `direct`, `shared-group`, `connection-request`, `email`. The suggested order is that order. A connection request is suggested **without** a note. Notes left this month are shown from config limits and our own records. No answer ever mentions a paid plan.

Core writes no message itself. It returns facts, sources, route, length and warnings; the agent writes; core checks and stores. The message is handed to PANT-3743 by one library call. Until that is merged, the owner copies the draft, sends it, and says so.

A comment draft opens only when a message to that author is recorded as sent. It has its own draft and its own yes. GigRadar never posts it: the owner does, and says so.

### 3.7 What came of it

A sent message sets one follow-up date through the networking store. A reply closes it. The post can be linked to a gig. Counts per place and per route show whether this earns its time.

## 4. What Could Go Wrong

- **High: the check looks good on fixtures and fails live.** Held-out set by another author, live figure per place, a stop rule.
- **High: the LinkedIn account is restricted.** Owner opens pages by default, no reader in core, page cap if the owner turns the other mode on.
- **High: message to the wrong person, or twice.** Handle needed, no matching by name alone, one open message per person, exact text approved elsewhere.
- **Medium: too few posts.** Hand-over and one monthly thread may give a handful of hits. The live figure per place shows it early.
- **Medium: PANT-3743 changes shape.** One story touches it, through one file.
- **Medium: a post tries to instruct the agent.** Data only, quotes checked word for word, no action hangs on a verdict.
- **Medium: a fifth place for outreach.** Contact records stay in one table; `gr-02-outreach-list` is told.
- **Low: other people's data piles up.** Text of posts set aside is deleted after 90 days; key and verdict stay so the post is not judged twice.

## 5. Dependencies and Constraints

Order: hp-01, 02, then 03 and 04, then 05 and 06, then 07, 08, 09. hp-10, 11 and 12 need 09. Only hp-10 waits for PANT-3743.

Shared files: `config/schema.ts`, `types.ts` and `src/mcp/tools/config.ts` get one line each, in hp-01, holding the whole section. Later stories change only `src/lib/config/hiring-posts.ts`. Tables are created on first use, so `store/schema.ts` is not touched. Queue, pacing, reservation, runner and scheduling files are never touched. No new library.

If hp-01 meets an open config change in the other two efforts, it merges after them; the conflict is one line.

## 6. Decisions and open questions

Defaults taken, because the material settles them:

| # | Decision | Default |
|---|---|---|
| D1 | Gig or something new | New `hiring_posts` table |
| D2 | Precision goal | 0.90 at 1 in 7, 70% found; 80% live after 20 |
| D3 | Model call in core | None; the run's agent judges `unclear` with a quote |
| D4 | Agency posts | Set aside, listed apart |
| D5 | Equity-only posts | Kept, ranked last; config can change it |
| D6 | Unknown pay or country | Kept, never sunk |
| D7 | Reddit, X, YC matching, Indie Hackers | Hand-over only or left out |
| D8 | Dashboard page | None in this epic |
| D9 | Drafts | Written by the agent, checked and stored by core |
| D10 | Comment before the route exists | Draft only; owner posts it |
| D11 | Wireframes, HTML copies, illustration | Skipped: no screen, and only Markdown was asked for |
| D12 | Method and version | tdd, although `hive.config.yaml` still says classic from before there were tests; minor version |
| D13 | hp-01 touches 17 files, more than the checklist likes | Kept whole: most are new or one line, and a check without its measure is not useful |

For the owner:

1. **May an agent read LinkedIn post searches in the visible tab?** LinkedIn's agreement forbids automated access, and an account can be restricted. Default: no, the owner opens the search.
2. **Which roles and countries go into the config, and in which order?** Default: the roles named in the request, in that order, and no country limit.

## 7. Verification Strategy

```
VERIFICATION PLAN:
  Tools: vitest, tsc --noEmit, npm run eval:hiring-posts
  Platforms: Node, MCP over stdio
  Automated: intent, facts, sameness, HN parsing from saved invented items, rank,
             routes, note count, draft checks, comment order, tool hints
  Manual: one live check per story, recorded as counts
  Not verifying: live sites in CI; whether a message gets a reply
```

## 8. Weakest assumptions

For the grill:

1. Phrase rules alone can reach 0.90 and 70% on posts written by another hand.
2. A 160-post invented set says anything about real posts. One wrong post moves precision from 0.93 to 0.88.
3. 20 judged posts will come in within weeks. At 1 in 7, that is 140 posts read, if none is a Hacker News post.
4. Hacker News has enough of these roles. Its thread is mostly full-time engineering, and its precision will flatter the total.
5. The owner will open searches and hand over posts by hand often enough for LinkedIn to be a real source.
6. An own table is better than a gig although posts are then missing from the shortlist, brief and dashboard, where the owner looks.
7. `fileDraft()` keeps its shape. It was read from uncommitted code.
8. An agent told to record only the owner's words does so. `by: "owner"` cannot be proven.
9. The author's name on the company site is a useful sign. Very early founders may have no site.
10. Phrases are English only.

## 9. Scale Assessment

```
SCALE ASSESSMENT:
  Files affected: ~35-40 including tests, most of them new
  Subsystems: new hiring-posts module, config, people, research, MCP, evals, one skill
  Migration required: no; new tables on first use
  Cross-team coordination: yes; PANT-3743 for hp-10, gr-02-outreach-list later
  Unknowns: 4 (live precision, volume, LinkedIn reading mode, final shape of fileDraft)

  RECOMMENDATION: Structured outline written; 12 stories, tdd, base dev
  RATIONALE: Many small parts behind one uncertain check. Test the check first.
```

SCOPE_CLASS: single-epic
