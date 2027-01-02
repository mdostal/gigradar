# Structured outline: hiring posts as a source

Builds on `design-discussion.md`, revision 2. Lines refer to `dev` at 322227a4.

## Part 1: Slices

| Slice | Story | The owner gets |
|---|---|---|
| 1. One post to a draft | hp-01 | A real post, checked and researched, with a draft to read |
| 2. Never twice | hp-02 | A warning before writing again, and a follow-up on the right day |
| 3. Posts come in | hp-03 | Runs read the due searches; the list fills by itself |
| **Review** | | Four weeks or 20 answers, see design 3.3 |
| 4. More ways in | hp-04 | Routes, notes used, optional comment |
| 5. Approval page | hp-05 | The message is approved on the page the owner already uses |

```mermaid
graph LR
  accTitle: Story dependency graph
  accDescr: hp-01 leads to hp-02 and hp-03. hp-02 leads to hp-04 and hp-05. PANT-3743 leads to hp-05.
  hp01[hp-01 post to draft] --> hp02[hp-02 never twice]
  hp01 --> hp03[hp-03 searches]
  hp02 --> hp04[hp-04 routes, comment]
  hp02 --> hp05[hp-05 approval]
  p3743[PANT-3743] --> hp05
```

The stories share the tool file and the skill, so they run one after another. hp-05 can go before hp-04.

## Part 2: Layers

| Layer | New | Reused |
|---|---|---|
| Config | `src/lib/config/hiring-posts.ts` | one line in `config/schema.ts`, `types.ts`, `mcp/tools/config.ts` |
| Logic | `src/lib/hiring-posts/{reading,post-key,known,searches}.ts` | `board-mcp/untrusted.ts`, `apply/dedupe.ts`, `forensics/screen.ts` |
| Store | `src/lib/store/hiring-posts.ts` | people, networking, company policies, research |
| Tools | `src/mcp/tools/hiring-posts.ts` | `research_public_info`, `search_people`, `update_networking_opportunity`, `record_application` |
| Instructions | `.claude/skills/gigradar-hiring-posts/SKILL.md`, `docs/hiring-posts.md` | |

## Part 3: Shared contracts

### Config, all optional, accepted in full by hp-01

```ts
hiringPosts?: {
  roles?: { id: string; label: string }[];             // order = preference; no default in core
  countries?: string[];                                // absent = no limit
  equityOnly?: "last" | "aside";                       // default "last"
  keepDays?: number;                                   // default 90
  searches?: { id: string; label: string; platform: string; url: string; everyHours?: number }[]; // default 72
  dailyLimits?: { platform: string; searches?: number; posts?: number }[];                        // default 3 and 40
  connectionNotes?: { platform: string; perMonth: number; sourceUrl: string; checkedAt: string }[];
}
```

`roles` through `keepDays` are used from hp-01, `searches` and `dailyLimits` from hp-03, `connectionNotes` from hp-04.

### Reading

```ts
type Intent = "hiring" | "offering" | "seeking" | "recruiter" | "other" | "unclear";
interface Reading {
  intent: Intent;
  hiresFor: "own-company" | "for-others" | "unknown";
  roleId: string | null;
  company: string | null;
  contactWish: "message" | "comment" | "email" | "form" | "unknown";
  pay: "paid" | "equity-only" | "unknown";
  country: string | null;
  quotes: { of: "hire" | "role" | "company" | "contact" | "pay" | "country"; text: string }[];
}
```

A post is shown when the reading that counts is `hiring`, a role is set, and neither a country limit, `equityOnly: "aside"` nor a scam mark sets it aside. The latest owner reading counts, else the latest agent reading.

### Tables, made on first use as in `store/warm-leads.ts`

| Table | Story | Holds |
|---|---|---|
| `hiring_posts` | 01 | one-way key, link, platform, author name, profile link, headline, posted, first and last seen, found by, text, company, state, `same_as`, note on founder and research |
| `hiring_post_readings` | 01 | post, by `agent` or `owner`, reading, reason, time |
| `hiring_search_visits` | 03 | search, platform, time, outcome, posts read, posts kept |

State: `open`, `aside`, `gone`, `erased`.

Contact records use existing tables: `interactions` with `external_ref` `hiring-post:<id>:message`, `:connection`, `:connection-note` or `:comment`; `networking_opportunities` with `source_ref` `hiring-post:<id>:message` and no `url`.

### Tools

| Tool | Hint | Story |
|---|---|---|
| `record_hiring_posts` | WRITE_IDEMPOTENT | 01 |
| `update_hiring_post` | WRITE_IDEMPOTENT | 01 |
| `list_hiring_posts` | READ_ONLY | 01 |
| `record_hiring_contact` | WRITE_IDEMPOTENT | 02 |
| `list_hiring_searches` | READ_ONLY | 03 |
| `record_hiring_visit` | WRITE_IDEMPOTENT | 03 |

## Part 4: Traceability

| Request (t-045) | Story |
|---|---|
| Find posts, LinkedIn first, then other places | 01 (hand-over), 03 |
| Tell hiring from selling, seeking, agency | 01 |
| Keep author, link, date, text, contact way, pay, country | 01 |
| Dedupe reposts | 01 (same link), 02 (same need) |
| Research company and founder before ranking | 01 |
| Draft, handed to the PANT-3743 route | 01 (draft), 05 (route) |
| Comment after the message, approved apart | 04 |
| Routes per person, note limit and use, no paid plan | 04 |
| Phrases and limits in config, generic core, invented fixtures | all; no phrases needed |
| Content engine | out of scope |

## Part 5: Follow-ons, not planned here

- Link to the owner's content engine, once decided.
- `comment.publish`, once the approval route has it.
- One list of due searches with plt-12.
- An API reader for the Hacker News thread, on the condition in design D7.
- The 280-character connection note in `src/lib/people/warm-leads.ts:175`; LinkedIn's help page says 200.
- `remember_person` stores LinkedIn links as typed; one form there would help every lookup.
