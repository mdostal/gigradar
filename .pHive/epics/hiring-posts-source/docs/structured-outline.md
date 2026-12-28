# Structured outline: hiring posts as a source

Builds on `design-discussion.md`. Holds the layers, the slices and the contracts that several stories use. Line numbers refer to `dev` at 322227a4.

## Part 1: Summary

A hiring post is a person to write to, not a listing to apply to. It gets its own small module and tables. The check "is this a real hire" comes first and has a pass mark. Everything after it is built only while the live figure holds.

**Locked:** no `Source`, no `Gig`, no queue. No model call in core. No LinkedIn reader in core. No send path. Unknown stays unknown and never sinks a post. The owner's judgement always wins.

## Part 2: Layers

| Layer | New | Reused |
|---|---|---|
| Config | `src/lib/config/hiring-posts.ts` | one line in `schema.ts`, `types.ts`, `mcp/tools/config.ts` |
| Rules (pure) | `src/lib/hiring-posts/{classify,facts,same-post,rank,outreach-plan}.ts` | `board-mcp/untrusted.ts` |
| Reading | `src/lib/hiring-posts/hacker-news.ts`, `searches.ts` | official HN API |
| Research | `src/lib/hiring-posts/research.ts` | `researchOrganization()`, `knownScam()` |
| Store | `src/lib/store/hiring-posts.ts`, `hiring-post-contacts.ts`, `hiring-post-drafts.ts` | people, networking |
| Tools | `src/mcp/tools/hiring-posts.ts` | `tool-kit.ts` |
| Evals | `src/lib/evals/hiring-posts/` | pattern of `evals/apply-quality/` |
| Instructions | `.claude/skills/gigradar-hiring-posts/SKILL.md`, `docs/hiring-posts.md` | |

## Part 3: Slices

| Slice | Stories | Works alone because |
|---|---|---|
| 1. Is it a hire? | hp-01 | Hand over posts, get verdicts with quotes |
| 2. Keep and correct | hp-02, 03, 04 | A clean list of real needs, and a live precision figure |
| 3. Find more | hp-05, 06 | A monthly automatic source and a list of searches to open |
| **Stop rule** | | Under 60% right at 20 judged posts: stop here |
| 4. Decide | hp-07 | Researched posts in order, with reasons |
| 5. Reach out | hp-08, 09, 10, 11 | Route and draft; the owner can send by hand from hp-09 on |
| 6. Learn | hp-12 | Follow-ups and results per place |

```mermaid
graph LR
  accTitle: Story dependency graph
  accDescr: Which story of the hiring posts epic needs which other story
  hp01[hp-01 hiring or not] --> hp02[hp-02 keep and correct]
  hp02 --> hp03[hp-03 facts]
  hp02 --> hp04[hp-04 one need once]
  hp03 --> hp05[hp-05 hacker news]
  hp04 --> hp05
  hp04 --> hp06[hp-06 search list]
  hp05 --> hp07[hp-07 research and rank]
  hp03 --> hp08[hp-08 contact routes]
  hp07 --> hp09[hp-09 message draft]
  hp08 --> hp09
  hp09 --> hp10[hp-10 hand over]
  p3743[PANT-3743] --> hp10
  hp09 --> hp11[hp-11 comment draft]
  hp09 --> hp12[hp-12 what came of it]
```

Stories share the tool file and the store file, so they run one after another. None is marked parallel.

## Part 4: Shared contracts

### Config, all optional, accepted in full by hp-01

```ts
// src/lib/config/hiring-posts.ts
hiringPosts?: {
  roles?: { id: string; label: string; phrases: string[] }[];      // order = preference; no default
  phrases?: { hiring?: string[]; offering?: string[]; seeking?: string[]; agency?: string[] }; // added to the defaults
  countries?: string[];                                            // absent = no limit
  equityOnly?: "last" | "normal";                                  // default "last"
  hackerNews?: { enabled: boolean };                               // default off
  searches?: { id: string; label: string; platform: string; url: string;
               everyHours?: number; reader?: "owner" | "visible-browser"; maxPosts?: number }[];
  contactLimits?: { platform: string; what: "connection-note"; window: "month"; value: number;
                    maxLength?: number; sourceUrl: string; checkedAt: string }[];
  keepAsideDays?: number;                                          // default 90
}
```

Phrases are plain text, matched as whole words without case. They are not regular expressions, so no owner text can hang the check.

| Key | First used in |
|---|---|
| `roles`, `phrases` | hp-01 |
| `keepAsideDays` | hp-02 |
| `hackerNews` | hp-05 |
| `searches` | hp-06 |
| `countries`, `equityOnly` | hp-07 |
| `contactLimits` | hp-08 |

### Verdict

```ts
type Intent = "hiring" | "offering" | "seeking" | "agency" | "other" | "unclear";
interface Verdict {
  intent: Intent;
  roleId: string | null;
  shown: boolean;                                  // intent hiring and a role matched
  evidence: { sign: string; quote: string }[];     // quote occurs word for word in the text
  rulesVersion: number;
}
```

A stored post has the rules' verdict and, apart from it, judgements by the agent or the owner. Effective intent: latest owner judgement, else latest agent judgement on an `unclear` post, else the rules.

### Tables, created on first use as in `store/warm-leads.ts`

| Table | Story | Holds |
|---|---|---|
| `hiring_posts` | 02 | one row per need: key, link, platform, author name and handle, posted date, text, verdict, facts, state |
| `hiring_post_judgements` | 02 | by, intent, quote or reason, time |
| `hiring_post_sightings` | 04 | post, link, author, where found, time, kind `same-link`, `repost`, `same-text` |
| `hiring_post_reads` | 05 | searches and threads looked at, outcome, counts |
| `person_contact_routes` | 08 | person, route, state, detail, seen at |
| `hiring_post_contacts` | 08 | person, post, action, route, with note, sent at, who said so |
| `hiring_post_drafts` | 09 | kind `message` or `comment`, route, text, revision, state, approval id |

States of a post: `new`, `aside`, `contacted`, `talking`, `closed`. Facts: `contactWish`, `pay` (`paid`, `equity-only`, `unknown`), `payText`, `country`, each with its quote or `unknown`.

### Tools

| Tool | Hint | Story |
|---|---|---|
| `check_hiring_posts` | READ_ONLY | 01 |
| `record_hiring_posts`, `judge_hiring_post` | WRITE_IDEMPOTENT | 02 |
| `list_hiring_posts` | READ_ONLY | 02 |
| `read_hacker_news_hiring` | WRITE_OPEN_WORLD | 05 |
| `list_hiring_searches` / `record_hiring_search` | READ_ONLY / WRITE | 06 |
| `research_hiring_post` | WRITE_OPEN_WORLD | 07 |
| `record_contact_route`, `record_hiring_contact` | WRITE_IDEMPOTENT | 08 |
| `plan_hiring_message` / `save_hiring_draft` | READ_ONLY / WRITE_IDEMPOTENT | 09 |
| `file_hiring_message` | WRITE_OPEN_WORLD | 10 |
| `link_hiring_post`, `close_hiring_post` | WRITE_IDEMPOTENT | 12 |

## Part 5: Traceability

| Request | Story |
|---|---|
| Find posts, LinkedIn first, other places, access and terms | 02 (hand-over), 05, 06; brief section 5 |
| Tell hiring apart, measured, correctable | 01, 02 |
| Keep author, link, date, text, contact, pay, country | 02, 03 |
| Dedupe reposts and repeats | 04 |
| Research company and founder before ranking | 07 |
| Message, then comment, each approved alone | 09, 10, 11 |
| Contact routes, note limit and use, no paid plan | 08 |
| Content engine link | out of scope, open follow-on |

Gaps: none.

## Part 6: Follow-ons, not planned here

- Link to the owner's content engine. Undecided which one.
- `comment.publish`, once the approval route has it.
- A dashboard page and a line in the daily brief.
- Due searches inside the run plan, after `plt-12-high-pay-searches-in-runs` and `plt-14-all-slots-on-core`.
- `gr-02-outreach-list` takes over contact records.
- The 280-character connection note in `src/lib/people/warm-leads.ts:175`.
