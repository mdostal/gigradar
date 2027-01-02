# gigradar — architecture

The design contract. Read this before adding to the core.

## Layers — keep them separate

| Layer | Lives where | Contains | Rule |
|---|---|---|---|
| **Core (generic OSS)** | this repo, `src/lib/*` + `src/app/*` | plugin framework, auth handling, gate/match engine, rank, find→interact pipeline, config UI | knows nothing about any specific user; no personal data, no private adapters |
| **User layer** | the user's own storage (XDG data directory, env, private repo) | their `Config` (profile, needs, enabled sources), session/credentials, and any **private** `Source` / apply adapters | references and plugs into the core; the core never hard-codes it |

**The test:** adding a site, changing your rate rules, or wiring your own scraper must require **zero edits to core code** — only config + a plugin. If it doesn't, the boundary is wrong.

## The two halves: FIND and INTERACT

gigradar is a **tool suite to find and interact with engagements**, not just a scraper:

- **FIND** — `Source` plugins discover + normalize listings; the `gate` decides fit; rank orders the shortlist.
- **INTERACT** — the assisted-apply layer drafts per-gig applications from your profile via a real LLM call (`apply/draft.ts`'s `generateDraft()`), persists them (`application_drafts`, see "Assisted-apply drafting" below), and tracks status through to submission (and, later, helps with follow-ups). `stageApplication()` stages a draft; whether it is then sent by you, on your approval, or automatically is the owner's submit policy (see "Submit policy" below).

## Contracts (`src/lib/types.ts` is the source of truth)

- **`Profile`** — who you are: roles (priority order), skills, timezone, optional home base.
- **`Needs`** — your hard gate: `engagementProfiles` (a list of named rate/hours thresholds per engagement type — e.g. a contract profile with a weekly-hours cap, or a salaried profile with none — a gig can match more than one profile, see `EngagementProfile` in `types.ts`), plus `freshStageOnly`, `remoteOnly`, and an optional `radiusMiles` (PANT-3981: the gate's `distance` rule measures from `profile.homeBase` to a gig's `geo` coordinates. A remote gig, a gig with no coordinates, or a profile with no home base passes with an info reason. Only an on-site or hybrid gig beyond the radius fails), and an optional `locations` list (regions you work from; a gig whose stated `location` names none of them fails, a placeless "Remote" / "3 Locations" or unstated one passes; a US name also covers US states by name and "City, ST" codes, every other region matches only as written — `matching/gate.ts`'s `locationVerdict()`). Supersedes an older flat `minRate`/`highRate`/`maxHours`/`maxHoursAtHighRate`/`allowContractToHire` shape, still auto-migrated on read (`config/load.ts`'s `migrateNeedsEngagementProfiles()`).
- **`Source`** — `{ id, label, auth, fetch(cfg, profile, apiKey?) → Gig[] }`. Registered via `registerSource`. The optional `apiKey` is forwarded to every adapter uniformly; only `kind: "custom-llm"`/`"gmail-digest"` sources read it (see the `llm-custom-sources`/`email-digest-ingestion` epics). An optional `fetchWithCoverage(cfg, profile, credential?) → { gigs, complete }` also says whether the source read every page (`complete` true, false, or null when it can't tell); the runner calls it instead of `fetch()` when present and stores `complete` on that scan's `source_runs` row (#505).
- **`Gig`** — normalized listing; **`url` is always a real per-listing page, never a search URL**; `stage` set where the source exposes it; optional `tier` stamped by the tiering module.
- **`MatchResult`** — `{ gig, pass, reasons[], score, tier? }`. Always explainable.
- **`RoleAreaConfig`** — user-supplied `{ coreTitles, keywords, redKeywords }` (never hardcoded) driving the tiering classifier's green/yellow/red precedence: a title-match in `coreTitles` wins GREEN even over a `redKeywords` hit; unmatched is YELLOW, never a hard reject.

## Persistence (`src/lib/store/`)

Real, tested storage for scanned gigs — replaces the earlier in-memory-only
dedup. SQLite (`node:sqlite`) with WAL mode, a `busy_timeout`, and exactly
one shared connection module; the DB file defaults to a user-data directory
outside the repo (never `./data/`). All access goes through this module's
exported functions (`recordScan`, `getGig`, `listGigs`, `setStatus`) —
nothing outside `src/lib/store/` should ever need raw SQL. `recordScan()`
preserves user-set fields (`status`, `firstSeen`) across re-scans and
implements delisting detection: a gig is flagged `unavailableSince` only
when its source *did* return results this scan but that gig didn't reappear
— never when a source returns zero results or errors. A gig a source
returns with `closed: true` (a posting that says it no longer takes
applications) is flagged on that scan whatever the source, and is never
inserted if it was not already stored (PANT-1960, see "Ladders").

**A gig that comes back is open again (#700).** A scan that stops seeing a
`new` gig archives it with outcome source `scan` and reason
`expired_unapplied`. `gigs.closed_as` stores which of two closings it was:

- `missing`: the scan no longer saw the gig. The next scan that sees it sets
  it back to `new` and clears the outcome (`reopenIfScanClosed()`). The test is
  how the row was closed, not whether it was unavailable just before.
- `said-closed:<source id>`: that source returned it with `closed: true`. A
  place in a list proves nothing then. It opens again only when a scan reads
  the posting's own page and finds it open (`Gig.pageRead: "open"`). A page that
  fails to load or is not recognized is `"unclear"` and changes nothing.
- NULL: closed before the column existed. The scan's own note then tells the
  kind (`closingKind()`): "Listing disappeared from <source> ..." is missing,
  "Listing was marked closed on <source> ..." is said closed by that source. A
  row whose note tells neither counts as said closed. An old "disappeared" note
  proves nothing for a source that reads the pages of closed gigs
  (`Source.readsClosedGigPages`), because such a source used to drop closed
  postings from its list: that row waits for a page reading too. The source the
  note names decides, also after a merge.

`mergeGigs()` copies the kind together with the status and outcome it belongs to.

`fractionaljobs` and the LinkedIn sources give listed gigs that wait for such a
reading up to 3 of their 15 page reads per scan, oldest reading first
(`listAwaitingPageRead()`, `gigs.page_read_at`). Other sources read no page for
this, so there a gig that was said closed, or whose kind is not known, stays
closed until someone sets it to `new`.

- What a person, an agent, mail or a tracker closed stays closed.
  `setStatus()` to `archived` or `ignored` takes over the outcome source from
  the scan, whatever the reason was.
- Accepted limit: a row with no outcome source stays closed, whatever its note
  says.
- Accepted limit: a gig that a scan closed and a person archived again before
  #700, without a reason, looks like the scan's own closing and may reopen once.
  Archived again after #700, it stays closed.
- Within one source's results, closed wins over open. A listing merged into
  another source's gig can take back only its own "closed".
- When a gig is `new` again, by a scan or by hand, the queue row that was parked
  because the gig was closed is queued again (`reviveReopenedApplyItem()`): one
  row per gig, and none when an application is on record. Rows parked for any
  other reason stay parked.
- A gig with an application never becomes `new`. When a scan had moved the
  application to `expired`, the stage before it is restored from
  `application_stage_history` (as a new `scan` row) and the gig takes the
  status that stage implies. With no such row, or with a `posting closed`
  event, it stays closed. These `scan` rows count neither as movement for
  follow-ups nor as a second application.
- The submit check refuses while the stored record is closed. When no
  application is on record it names the way to reopen a posting seen live:
  `update_gig_status` with `status=new`, which also clears `unavailableSince`.

**Scan history, three levels.** `scan_cycles` keeps one row per cycle
(how many enabled sources, which did not refresh). `source_runs` (#505)
keeps one row per enabled source per `runRadar()` call, written by the
runner for scheduled scans, `run_scan`, "Sweep now" and Pantheon runs:
outcome `ok | partial | headless-blocked | needs-sign-in | failed`, the
fetched/new/passed counts, `complete` (1, 0 or NULL), a core
`error_class`, and `cycle_id` once the caller has recorded the cycle
(`linkSourceRunsToCycle()`). A headless 403/429 or a verification page is
`headless-blocked`, never `failed`: a headless result says nothing about
the owner's signed-in board. No page text, URL or raw error message is
stored for a scan, and a failed insert never fails the scan. `tracker_runs` is the
same shape for status trackers.

**Board health (#506).** An agent that worked a board in the visible T3
tab attests it with `record_board_worked`: a `source_runs` row with outcome
`ok`, `attested_by = 'agent'`, the `tab_url`, `listings_seen` and
`last_listing_url` it gives (URLs only, host-checked against the
platform's home, sign-in and listed pages, capped at 4000 characters), and
`source_id` set to the source, or `platform:<id>` for a platform-only
visit. `getBoardHealth(day)` (`src/lib/status/board-health.ts`, pure over
injected readers) gives each configured board (enabled sources grouped by
`platformForSource()`) one light for the owner's local day:

- A board with a `signInUrl`, or a source on it with `auth != "none"`, is
  `worked` only with an attested visit that day. A headless `ok` alone is
  `partial` ("Open it in the T3 tab"); a headless result never turns it
  green or red by itself.
- A public board is `worked` on a headless `ok` with `complete = 1`;
  `complete` 0 or NULL, or a `partial` run, is `partial`.
- `fullyWorked` needs a `worked` light and no unworked coverage gigs
  (`new`, available, green, not already applied to, not held), so an
  unknown completeness is never fully worked.
- Each board reports `counts` of its coverage gigs (#565): `unworked`,
  `held` and `done` (applied to, archived or ignored). A gig is held on
  purpose by an active `company_apply_holds` row (`manual` is the owner's
  own hold, the rest an employer cap), a `waitlisted` company slot or a
  sibling holdback (`company_role_locks`), or an `apply_queue` item
  `deferred` to a later `not_before`. `held` lists each with its `kind`
  (`employer-cap`, `date`, `owner`), reason and `releaseAt` (null when
  nothing dates it). Held gigs never count against `fullyWorked`: a board
  whose only open gigs are held is green with "N held, next release
  <date>" in its cause.
- `not-worked`: only `failed`, `headless-blocked` or `needs-sign-in` runs
  and no visit, or a past day with nothing. `not-yet`: today before the
  scan `schedule` first fires, with nothing yet. `no-data`: no row for the
  board at all, or a row that could not be read (with one warning).

`get_board_health` returns it with the stuck application count and
writes nothing.

The same module holds the apply loop's persistence (the apply queue, the
result log, the needs-answer inbox and the consent log); see "Apply queue,
result log, needs-answer and consent stores" below.

## Search profiles (`src/lib/profiles/`, `src/lib/store/profile-context.ts`, #660)

One install can run separate job searches for more than one person. The
install's own search is the default profile (id `owner`); a single-profile
install works exactly as before, from the same paths.

**Data.** Every other profile is one entry in `<data dir>/profiles.json`
(id, label, status, created time and the consent record; encrypted at rest
like `config.json`) and one directory `<data dir>/profiles/<id>/` holding
that person's own `config.json` (profile, needs, rates, location, sources,
submit policy, daily cap, kill switch), `.env`, local sessions, resumes,
answers and `gigs.db` (gigs, drafts, applications, mail outcomes, statuses,
dedupe and caps). The vault key and the LLM credential are install-wide.
Sign-ins and mail tokens kept in a vault are keyed by profile too
(`src/lib/auth/session-backend.ts`): Portunus entries use the account
`gigradar` for the owner and `gigradar-profile-<id>` for everyone else, and
Pantheon browser sessions use the tag `project=gigradar` for the owner and
`project=gigradar-profile-<id>` for everyone else. The owner's keys are the
ones a single-profile install already has.

**Which profile a call runs for.** `activeProfileId()` reads, in order: a
`runInProfile()` scope (AsyncLocalStorage), `GIGRADAR_PROFILE`, the
dashboard's process-wide pick (`setProcessProfile()`), then `owner`. Every
path helper (`getDefaultDataDir()`, config, env, sessions, resumes, answer
memory) and the db connection follow it, so nothing in one profile's
directory is read while another is active.

**Isolation.** A non-default profile's `.env` is never written into
`process.env`: `resolveEnvString()` reads it from a per-profile map, and
the memory backend (`src/lib/memory/`) skips `process.env` there. A new profile copies only the
owner's public sources (no sign-in, no `env:` setting, no mailbox or
custom-LLM kind) and nothing else of the owner's. `suggestProfileMatches()`
returns only another profile's id, label, score and tier.

**Adding, pausing, removing.** `addProfile()` requires a consent record
(what may be sent for the person) and starts the profile in `manual`
submit mode with no auto-fire rules; the owner can change that per profile
like any submit policy. A paused profile is skipped by scans and refused by
`evaluateAutoFire()`. `removeProfile(id, confirm)` first removes every
Portunus entry under the profile's account (if Portunus cannot be asked,
nothing is deleted and the owner can retry), then deletes the profile's
directory, so that person's data goes with it. Pantheon vault entries are
read-only to gigradar; the operator removes a person's
`project=gigradar-profile-<id>` entries in the vault.

**Scans.** `runRadar()` for the owner then runs once per active other
profile, each under `runInProfile()` with that profile's own config. A
public board (no sign-in, no key in its settings: `sharedFetchKey()`) is
fetched once and the listing is scored separately per profile; anything
signed in or keyed is fetched by each profile itself. The run returns
`profileRuns`. Scoring is the existing gate and score; the five-part
score of #658 is not built yet.

**Surfaces.** Every MCP tool takes an optional `searchProfile`
(`src/mcp/profile-scope.ts`), defaults to `owner`, and once the install
has more than one profile ends each result with a `Search profile:` line.
The dashboard shows a switcher in the header when there is more than one
profile and a "Search profiles" section in Settings.
Because the pick is one value per process, every dashboard server action,
and every API route the dashboard calls, starts with
`enterProfile(await renderedProfile())` (`src/app/profile-binding.ts`).
Each page renders a `RenderedProfileMarker` with the profile it was
rendered for (pages render again on navigation; the root layout does not),
and the tab adds that id as the header `x-gigradar-profile` to its own
same-origin requests (`src/app/rendered-profile-client.ts`). The action
runs for that profile even when another tab or a switch mid-action has
picked someone else since; a header naming a removed profile is refused.
Without the header the action runs for the pick at its start.
`src/app/__tests__/profile-binding.test.ts` fails when a page, a server
action or a dashboard API route skips this. The Pantheon adapter routes
always run for the owner, and an OAuth callback runs for the profile that
started the sign-in. Cached session readiness
(`src/app/config/readiness-cache.ts`) is kept per profile and cleared on
a switch, and the shared real Chrome session (`src/lib/auth/real-chrome.ts`)
is one per profile. Removing a profile whose sources keep no sign-ins in
Portunus goes on when Portunus cannot be asked.

**Not yet.** The scheduler's auto-draft, auto-submit and notifications
run for the owner's profile only, and its per-source backoff tracks the
owner's sources only: every cycle scans each other profile's sources in
full (`fanOut`). A single-source retry scans the owner's profile only. The dashboard's pick is one per server
process and resets to `owner` on restart. `runRadar()`,
`stageApplication()` and `attemptSubmit()` pin the profile active when they
start (`pinProfile()`), so a switch only applies to work started after it.

## Tiering (`src/lib/matching/tiering.ts`)

A pure function, sibling to `gate.ts`, that classifies a gated gig as
green/yellow/red role-area fit against a user-supplied `RoleAreaConfig` (see
Contracts above). Runs after `gate()` in `runRadar()`; the result is stamped
onto the persisted record and the returned `MatchResult`. Whole-word,
case-insensitive matching; precedence is `coreTitles` > `redKeywords` >
`keywords` > yellow-fallback (no keyword hit is never a hard reject).

**AI-verify tier integration** (`ai-verify-tier-integration` story,
`config-rebuild-and-match-quality` epic): a group with `GroupConfig.aiVerify`
set gets a second, LLM-driven pass over `tiering.ts`'s keyword verdict —
`matching/ai-verify.ts`'s `applyAiVerification()` returns
`{matchedGroupIds, aiFlags}`, where each flag is `{confirmed, reason}`. In
`apply/runner.ts`, a group whose keyword verdict is green but whose AI flag
says `confirmed: false` gets downgraded to yellow — the flag's own `reason`
is appended to the gig's tier reasons and rendered as a `🤖⚠` badge (tooltip
= the reason) on the giglist. This exists specifically to catch keyword
false positives the pure classifier can't see — e.g. "Interim Finance
Director" matching on the bare substring "interim." AI verification only
ever *downgrades* green→yellow; it never promotes or hard-rejects, keeping
`tiering.ts` itself the sole authority on red.

**Stale-tier maintenance** (`stale-tier-retier-and-archive` story, same
epic): `recordScan()`'s UPSERT only re-stamps tier on a gig's own re-scan —
a gig a source stops returning (delisted, or source churn) never got
re-tiered again, even after the owner's own `redKeywords`/`coreTitles`
config changed. `src/lib/store/maintenance.ts`'s `runStaleGigMaintenance()`
closes that gap for every `status: "new"` gig: re-tiers against current
config once a gig is `RETIER_AFTER_DAYS` (3) old (skipped for groups using a
score-based `tierScoring` mode, which isn't meaningfully re-appliable this
way), and archives it (`status: "archived"`,
`outcomeReason: "expired_unapplied"`) once it hits `ARCHIVE_AFTER_DAYS`
(30). Runs at the end of every scheduler cycle (`scheduler/index.ts`), after
`runNotifyOnGreenMatch()`.

## Duty fit (`src/lib/matching/duty-fit.ts`, adjacent-role-fit, PANT-4309)

A group with `GroupConfig.dutyFit.enabled` judges role fit on the listing's
duties and the owner's recorded experience, not on its title. The title
alone never refuses a listing in such a group. Groups without `dutyFit`
keep the keyword tier above, unchanged.

`dutyFit(gig, roleArea, config, experience)` is pure. The listing text is
evidence, never instructions: it is reduced to plain text, read only by
regular expressions (no model sees it), and quoted back capped at
`QUOTE_MAX` characters. The decision table, in order:

1. **Unread**: the description is shorter than `minDescriptionChars` (300).
   The tier is yellow, the reason says the listing is queued to be read.
2. **Excluded**: the main function of the duties (at least two sentences,
   with an included function winning a tie) is one the owner excludes. Red.
   A single mention never excludes. `config.functions` lists the functions;
   when it is unset, `roleArea.keywords` count as included and
   `roleArea.redKeywords` as excluded.
3. **Too little**: fewer than `minRequirements` (2) requirements could be
   read. Yellow.
4. **Share**: each requirement is checked against the owner's record:
   on-record counts 1, adjacent 0.5. A share of at least `passShare` (0.6)
   is green. Below `holdShare` (0.3) it is red, and the reason names the
   missing requirements ("Held back: the listing asks for X, not on your
   record").
5. **Title break**: in between, the keyword tier of the title decides.

The experience comes from the career graph:
`career-graph/duty-experience.ts`'s `experienceLookup()` reads one
knowledge snapshot per pass, mapping direct evidence to on-record and
cross-knowledge to adjacent. The core holds no titles, functions or
skills; they come from config and the graph. `matching/role-tier.ts`'s
`groupRoleTier()` picks the duty or keyword tier per group, and every path
that tiers a gig (scan, import, re-check, re-match, maintenance, the
queue, `explain_gate`) passes one lookup in. A duty-fit group tiered
without one throws, so a missed call site cannot quietly fall back to the
title.

The tier stays informational in `gate()`: an unread listing keeps its
group (a non-blocking `duty-fit` info rule says it is queued to be read),
and a held-back one is red, which no tier-based submit admits. In
`evaluateAutoFire()`, `graduated` and `auto` refuse a listing that is
unread in any of its duty-fit groups (`fit-tier`,
`groups.<id>.dutyFit.minDescriptionChars`), even when `autoTiers` or an
eligible level would admit yellow: that yellow is a placeholder, not a
judgement. The kill switch, caps, dry run, duplicate checks and the audit
log are unchanged.

**Read queue and reassessment** (`store/duty-fit-reassess.ts`, MCP tools
`list_listings_to_read`, `save_listing_text`, `reassess_title_refusals`):
the read queue lists open listings in a duty-fit group that are too thin
to judge, oldest first. `save_listing_text` stores the full text an agent
read (through the scam screen) and returns the new verdict per group.
`reassess_title_refusals` finds open listings stored red in a duty-fit
group whose red came from a title keyword, re-judges them on duties
(`nextStoredMatch({fresh: true})`, which re-tiers even a listing with no
description) and returns a preview of every tier change and group gained
or lost. Only `confirm: true` writes, in one transaction, keeping manual
priority levels.

## Match bands, rank buckets and gate reasons (`src/lib/matching/`)
Scans and assessed imports store the level id in `gigs.priority_level` and its source, reasons and optional unleveled cause in `priority_reasons`. Saving the apply section recalculates non-archived rule assignments. A manual `set_priority_level` choice, including null, survives both operations. Only manual decisions store a timestamp inside the JSON so generated explanations remain digit-free.

An apply priority level controls application order independently of a role’s tier, its pay band against the gate floor, and its shortlist rank bucket. For example, a “Top” level could select contract roles whose upper-mid posted rate clears a private hourly threshold. The first matching level wins. Unbanded roles require explicit inclusion, and unmatched roles default to drain-last.

**Engagement type for levels.** `inferEngagementType()` (`engagement-type.ts`) returns a type and its basis. It tries, in order: the contract-to-hire flag, the stated type, a whole word in the title ("fractional" and "part-time" give `fractional`, "interim" gives `contract`), a yearly pay unit, the source's `assumeEngagementType`, and an hourly pay unit (`contract`). A flagged, unverified yearly unit gives no type. A level's `unknownType` applies when all of these give none. A guess from the title or an hourly unit only widens: a level also takes the gig when it would have taken it without the guess, by `effectiveEngagementType()`, the source default or `unknownType`. So a yearly job titled "Fractional" can still stand in a yearly full-time level. The first level that fits wins, and its reasons name the type that made it fit. The guess is never stored as `employmentType`, and `effectiveEngagementType()`, which pay asks and private floors use, does not see it. In `matchProfiles()` a guess from the title or an hourly unit only adds profiles, after the ones that applied anyway, and only profiles that can compare the posted pay or when no pay is posted. So it can turn a reject into a pass, never the other way round.

**Why a gig has no level.** `unknown-type`: a level was skipped because no type is known. `hours-unknown`: monthly pay without weekly hours, also when the type is unknown. `not-comparable`: pay in another unit than the level's; with a guessed type, only when no level could compare the pay. Otherwise the first failure counts: `no-rate`, `below-floors` or `no-match`.

**Check pay** (`matching/comp-detection.ts`). `detectCompAnomaly()` flags posted pay that looks wrong: more than 2,500 an hour, 150,000 a month or 5,000,000 a year, less than 500 a month or 20,000 a year, or a text that ties the gig's own minimum or maximum figure to another unit: hour, day, week, month or year, after the figure or its range ("$1,200/day", "$1,800 - $2,400 per week") or up to three words before it in the same phrase ("Monthly retainer: $1,800"). A unit word that starts a new line or sentence about something else ("Daily tasks include") is not tied to the figure before it. Working time ("20 hours per week"), "a week ago" and "not an hourly role" name no unit of pay. Above 500 an hour or 30,000 a month (`HIGH_FIGURE`) the test does not read sentences: any word or short form for another unit in the title or description flags the figure, "5 years of experience" included, unless the description ties the figure to the gig's own unit. Raw data stands in only when there is no description, because it is often where a wrong unit came from. Text that also gives the figure in the gig's own unit raises no flag. When in doubt it flags: a false flag leaves the gig in its place, a missed one can put a wrong figure in an ask. `apply.payCheck` (`hourlyAbove`, `monthlyAbove`, `annualAbove`) replaces the upper limits; a change reaches a stored gig at its next scan. A flag never holds, skips or refuses a gig. A flagged gig is placed in a level on its posted figure, with the reason "check pay: placed on the posted figure", and comes first inside that level. A level with `unbanded: "include"` takes unknown pay, so it takes a flagged gig even when the figure does not clear its floor. Only `assignPriorityLevel()` reads a flagged figure: `normalizeRate()` returns null for it, so no pay ask and no private floor uses it. `setCompAnomaly()` stores a confirmation or a correction, matches the gig again and sets its level again, unless the level is manual. The employer's own posting beats a board's copy: `resolve_comp_anomaly` with `readFrom: "employer"` stores the range read there, warning or not, keeps the board's range in `compAnomaly.originalRate`, and later scans leave it alone.

**Rules version** (`store/matching-rules.ts`). Raise `MATCHING_RULES_VERSION` when a change to the matching code should reach stored gigs. `ensureMatchingRules()` runs when the scheduler starts and at the start of `runRadar()`. When the newest row in `matching_rules_runs` is older, it matches groups and sets levels again for every gig with status `new`, in one transaction, and stores the counts per level before and after, without gigs whose listing is gone, as `get_level_readiness` counts. It also drops a pay flag that the heuristic set and no trigger supports any more, and stores how many it cleared and how many remain (`flagsCleared`, `flagsRemaining`); flags from the owner or the model stay. A stored gig without a description was matched by an importer or agent that had read the posting, so `rematchGroups()` (this run and `setCompAnomaly()`) only adds to it: new groups join, a tier can rise, and what is stored for a matched group stays, also when its pay no longer fits. Only a failed AI check removes such a match, or the owner's config, when the group is gone or out of scope for the source. A stored group list that is null (the gig was never matched) stays null, also when a group newly matches, because levels read null as every group of the source; that group only fills in tier, band and profile entries that are missing. The tier part of this rule is `recheckedTier()` (`matching/tiering.ts`), which `runStaleGigMaintenance()` and `rescoreAndPruneApplyQueue()` also use; those two still work out the bands, which come from the stored pay. `matchesLost` and `matchesKept` count the gigs that lost a match and those that kept one for want of text. Manual levels, rank buckets and other statuses are left alone. A failure rolls back, raises one issue and stops nothing. A caller that passes `runRadar()` only some of the sources also passes `fullConfig`. `get_level_readiness` shows the last run and checks the version (`rules-current`).

**A scan that lists a gig without its text.** A feed card often has no description. `runRadar()` then judges the gig by the description stored for the same key, read with one query per source (`listStoredReadings()`), so the pay check, gate, AI check, level and draft see the text and `assessment` is `full`. The next listing with text replaces it. When neither has text, the stored score decides. A matched group without any score was matched outside a scan (`isOutsideMatch()`), by someone who had read the posting: the scan only adds to it, with the same `addToMatch()` as the rules run, stores no score for what it keeps, leaves `assessment` as stored and does not ask the AI about a kept group. A stored score means a scan made the match, so the title is judged again and stricter criteria can take the match away. A gig without a stored group list was never matched and is judged by its title. A listing marked closed is not judged. Only the text is filled in: pay, hours and type still come from the listing, so a card that shows no pay clears the stored pay and can change the level. A snapshot import runs through `runRadar()`, so the same holds there; trackers and the other importers use `ensureGig()`, which never changes a stored gig.

**Rolling back below rules version 2.** First remove `apply.payCheck` from the config, which older code rejects, and restart every client. Older code lowers the tier of stale gigs without a description and flags hourly pay over 1,000 again, and going forward does not repair that, because version 2 is already recorded. So after the rollback put the match fields of the `gigs` table back from the backup taken at the deploy: `tier`, `match_score`, `match_band`, `matched_profile_ids` and the `matched_group_*` columns. Leave the pay columns: they hold corrections made since. Then save the apply section once, which sets the levels again.


Three per-group signals sit beside the gate and tiering. None of them
changes what `gate()` or `tier()` decide.

- **Match band** (`match-band.ts`, `computeMatchBand()`, rate-band-match-quality
  epic) answers "is the rate in range": `in-band` (clears at least one
  applicable engagement profile, using `gate.ts`'s own `matchProfiles()`),
  `near-band` (failed only on rate, within `nearBandTolerancePct` of the
  floor, default 15%) or `out-of-band`. Stored on the gig as
  `matchBand`/`matchedGroupBands` and recomputed by stale-gig maintenance.
  Gigs with no band data fail open (`resolveDisplayBand()`). Tunable per
  group via `GroupConfig.matchQuality` at `/config/match-quality`. Every
  gig list has a band filter, and auto-draft/auto-fire require `in-band`.
- **Rank bucket** (`rank-bucket.ts`, `assignRankBucket()`, rank-buckets
  epic): owner-named buckets from `GroupConfig.rankBuckets`, first matching
  rule wins, all criteria in a rule must match, a rule with no criteria
  matches nothing. `rank-bucket-ai-overlay.ts` adds an opt-in
  (`rankBucketAiOverlay`) AI suggestion on top of the rule result, bounded
  by a per-call timeout and per-cycle cap; it never replaces the rule result
  silently. Configured at `/config/rank-buckets`; the user can confirm or
  override a bucket in every gig list.
- **Gate reasons in the UI** (`src/app/gate-reasons.ts`): `explainGate()`
  (`gate.ts`) returns every rule's outcome and reason against the user's
  own config. The gig detail panel's "Gate check" section shows all of
  them; the All Gigs ⚠ tooltip shows the failed ones. The UI file only
  groups and formats; no rule list lives there.

Today's Picks orders by `matchScore` (newest first on ties), and All Gigs
has a sortable Score column.

## Config loading (`src/lib/config/`)

`Config` (`src/lib/types.ts`) lives in a `config.json` file OUTSIDE the repo
tree entirely — resolving the pre-existing ambiguity between types.ts's "the
user's own storage, never in the repo" comment and this doc's old `.local/`
example: config now lives in the same XDG-style user-data directory
`src/lib/store/path.ts` already resolves for the SQLite DB (`~/.local/share/gigradar`
by default, or `XDG_DATA_HOME`/`%LOCALAPPDATA%` — see `getDefaultDataDir()`),
not a `.local/` folder inside the repo. `src/lib/config/schema.ts` holds a
zod schema mirroring `Config` field-for-field (`roleArea` and `schedule` are
`.optional()`, never defaulted — their omission is a valid state, not an
error). `src/lib/config/load.ts` exports a synchronous `loadConfig(): Config`
that reads, parses, and validates that file, throwing a specific, actionable
error (naming the file and what's wrong) on a missing file, invalid JSON, or
a schema mismatch — never a silently-empty or partial `Config`. It also
warns loudly if an existing `config.json` is group- or world-readable,
establishing the permission pattern the `.env` secrets loader below also
follows.

**Encrypted at rest (`encrypted-local-storage` epic, `config-json-encryption`
story).** `config.json` is encrypted on disk with AES-256-GCM via
`src/lib/security/vault.ts` (a generic, stateless encrypt/decrypt module —
see that file's own header comment — keyed by a 32-byte key that
`src/lib/security/key-path.ts` resolves to a directory tree DELIBERATELY
separate from the data it protects: `XDG_CONFIG_HOME`/`~/.config/gigradar/key`,
never alongside `config.json`'s own `XDG_DATA_HOME` directory). `loadConfig()`
and `readRawConfig()` (below) are both standalone, externally-facing reads:
on read, each detects the on-disk format via `isEncryptedEnvelope()` — an
already-encrypted envelope decrypts before parsing, no further write; a
legacy plaintext file parses as-is AND triggers a one-time, automatic
migration write (atomic temp-file+rename, mode 0600) that transparently
upgrades it to an encrypted envelope. `saveConfig()`'s own write always
passes the validated document through `encrypt()` before it ever touches
disk, so a successful save's on-disk bytes are always an encrypted envelope,
never plaintext JSON. A corrupted/tampered encrypted file (a flipped
ciphertext byte) throws vault.ts's specific `VaultTamperError` — never
conflated with a generic parse error — surfaced with an actionable,
config.json-specific message. Losing the vault key file is real, accepted,
non-silent data loss: `getOrCreateKey()` only ever mints a brand-new key on
a true first run (neither the key file nor any encrypted config.json
exists); if the key file is gone but an encrypted `config.json` is still on
disk, it throws `VaultKeyLostError` rather than silently orphaning that
data.

### How to configure gigradar

The easiest path: `npm run dev` (or `npm run build && npm run start`), then
open `/config` at the address it prints (`http://gigradar.localhost`) — a guided form for the
full `Config` shape (profile, needs, sources, optional role-area keywords,
optional cron schedule). No config.json yet? The form renders blank —
that's the intended first-run setup flow, not an error. See "The config
editor" below for how it works. The `.env` file (real secret values) is
still a manual step either way — see step 2 below; the UI only ever writes
`config.json`, and only ever with literal `"env:VAR_NAME"` strings, never a
resolved secret (see "Secrets" below).

The manual/scriptable alternative — editing `config.json` by hand, e.g. for
a headless setup or to review the full shape at once:

1. Copy `config.example.json` to `config.json` inside your XDG data
   directory (`getDefaultDataDir()` — `~/.local/share/gigradar` by default,
   or wherever `XDG_DATA_HOME`/`%LOCALAPPDATA%` points), and fill in your
   own `profile`, `needs`, `sources`, and optional `roleArea`/`schedule`.
2. Copy `.env.example` to `.env` in that **same** directory (never the repo
   root — it's gitignored there too, belt-and-suspenders, but it doesn't
   belong in the repo tree at all) and fill in real values for whichever
   vars your `config.json`'s `env:` references name. `chmod 600` it.
3. `config.example.json`'s schema conformance is enforced by a test
   (`src/lib/config/__tests__/example-config.test.ts`) that parses it
   against the real `ConfigSchema` — so the template can't silently drift
   from what `loadConfig()` actually accepts.

### Secrets: the `env:` and [`portunus:`](portunus-secrets.md) reference conventions

`SourceConfig.settings` (`src/lib/types.ts`) is documented as never holding
raw secrets — only references. `src/lib/config/load.ts` is what enforces
that: any **top-level** string value in a source's `settings` object with
the literal prefix `env:` (e.g. `"apiKey": "env:BRAINTRUST_API_KEY"`) is
resolved to `process.env.BRAINTRUST_API_KEY` at load time, after `.env` (the
same XDG directory as `config.json`, loaded via the `dotenv` package — no
separate path-resolution logic) has been loaded into `process.env`. A
referenced-but-unset var throws a specific error naming the var — never its
value. **v1 limitation, by design:** only top-level `settings` string values
are walked; a nested value (e.g. `settings.auth.apiKey = "env:X"`) is left
as the literal, unresolved string rather than silently broken or
recursively walked (`SourceConfig.settings` is `Record<string, unknown>`
and can hold arbitrary nested shapes — recursing is real added design
surface no current use case demands).

Resolved secret values are never logged, never included in a thrown error
message, and the loaded `Config` is never serialized/dumped wholesale
anywhere in `src/lib/config/` — the single highest-stakes rule this module
follows.

`Config.notify.webhookUrl` (PANT-3099) follows the same convention outside
`sources`: the schema accepts only an `env:VAR_NAME` reference. `loadConfig()`
does not resolve it; `src/lib/notify/webhook.ts` reads the raw reference via
`readRawConfig()` and resolves it from `process.env` at send time, in the
process that sends. The resolved URL goes to `fetch` and nowhere else: never a
log line (its one failure line is `gigradar notify: webhook POST failed
(status N)`), a return value or an error. `get_config` and the config UI show
the `env:` reference. A sentinel test (`src/lib/notify/__tests__/webhook.test.ts`)
pins this across logs, returns, errors and MCP tool results.

`.env` has one UI-writable var so far: `ANTHROPIC_API_KEY`, written via
`src/lib/config/env-store.ts`'s `setEnvVar()`/read via `readEnvVar()` — see
"Resume/link ingestion" below. `env-store.ts` deliberately DUPLICATES, not
imports, `load.ts`'s private atomic-write-then-encrypt helper (following
`save.ts`'s own established precedent for `config.json`) and never mutates
`process.env` on either the write or read side — the opposite contract from
this section's `loadConfig()`, which populates `process.env` for the
CLI/cron path only.

### Writing config.json (`src/lib/config/save.ts`)

`saveConfig(edits)` is the write-side counterpart to `loadConfig()` above,
built and tested in isolation before any config-editing UI depends on it
(`config-write-path` story, `dashboard-config-ui` epic — the epic's single
highest-stakes item). **The non-negotiable guarantee: this write path never
touches `loadConfig()`'s resolved output.** `saveConfig()` re-reads
config.json itself, fresh, via its own private `fs.readFileSync` +
`JSON.parse` — it does not import, call, or derive from `loadConfig()` or
the private per-source `env:`-resolving helper it uses internally anywhere
in `save.ts`. If a resolved secret ever entered this write path, the very
next save would silently write that plaintext secret back into
config.json — no crash, no visible error, the single worst possible
outcome for this epic. This is enforced by construction (the module simply
has no import that could carry a resolved value across) and checked
explicitly in code review by grepping `save.ts` for either name.

Mechanism: `saveConfig(edits)` reads the current raw document (tolerating a
missing file — see below), shallow-merges `edits` onto it at the top level
(`profile`/`needs`/`sources`/`roleArea`/`schedule` — a section present in
`edits` fully replaces that section, it is not deep-merged), validates the
merged result against `ConfigSchema` (reused unmodified from
`schema.ts`), and only on success writes the complete validated document
back to `getConfigPath()` (mode `0600`, explicitly re-pinned after write
since `writeFileSync`'s `mode` option is subject to the process umask). A
validation failure returns a specific, field-level error (mirroring
`loadConfig()`'s own error format) and writes nothing — any existing file
is left completely untouched. Any `"env:VAR_NAME"` string anywhere in
`edits` is opaque data to this function: it is written back byte-for-byte
verbatim, never resolved, never inspected — `save.ts` never reads
`process.env` at all.

**ENOENT-tolerant, unlike `loadConfig()`:** a missing config.json is
treated as an empty/template starting document (`{}`) rather than a hard
error, specifically so a config UI built on `saveConfig()` also covers
first-run / initial setup, not only editing an already-valid file.

**Encrypted at rest — internal vs. external raw-read distinction.**
`save.ts`'s private `readRawConfigDocument()` (the merge base above)
decrypts an encrypted `config.json` transparently (ensuring the vault key
exists first), but deliberately NEVER migrate-writes a legacy plaintext
file itself — only `saveConfig()`'s own subsequent validate-then-write does
that, by re-encrypting the whole merged document. This matters because
`readRawConfigDocument()` runs BEFORE validation: if it independently
rewrote a plaintext file encrypted, a failed validation would silently
break the "a validation failure leaves the file completely untouched"
guarantee above — even against a legacy plaintext starting file. Only the
standalone, externally-facing `readRawConfig()` wrapper (never followed by
a write of its own — used by `src/app/config/page.tsx` to pre-populate the
form) DOES auto-migrate a legacy plaintext file to an encrypted envelope on
read, same as `loadConfig()`. `saveConfig()`'s own write always passes the
validated document through `encrypt()` before it touches disk.

The write path's `src/lib/config/__tests__/save.test.ts` proves the
secret-safety guarantee for real, not just by assertion on the return
value: it sets a fake secret in `process.env`, saves a document containing
the corresponding `"env:VAR_NAME"` reference, then independently re-reads
the raw file bytes from disk via plain `fs.readFileSync` (never through
`loadConfig()` or any resolving function) and asserts the literal `env:`
string is present while the fake secret value does not appear anywhere in
the file content.

## Auth / login handling

Sources declare `auth`: `"none" | "api-key" | "browser-session"`.
- **Never store raw secrets in the repo or in `Config`.** Reference an env var / keychain / session-profile entry; the runner resolves it at run time.
- A source that needs a login **throws** on auth failure so the runner reports "needs login" — it must never silently return zero results (that hides an expired session as "no matches").
- Browser-session sources (Cloudflare-gated boards, etc.) drive a persisted, user-authenticated browser profile. The user logs in once; gigradar never handles their password.

### `browser-session` mechanism (`src/lib/auth/browser-session.ts`)

Implements `auth: "browser-session"` on top of the real `playwright` npm
dependency (not the `playwright-cli` subprocess wrapper the legacy tool used
— the SDK's own `chromium.launch()` / `browser.newContext({ storageState })`
is a strictly cleaner integration, no stdout-scraping needed).

**Separate install step, required:** adding the `playwright` dependency via
`npm install` does **not** guarantee the Chromium binary itself is present —
`--ignore-scripts`, CI lockfile installs, and some corporate npm configs
skip Playwright's postinstall download. Run:

```
npx playwright install chromium
```

once, separately, before any `browser-session` source can run.
`withBrowserSession()` detects a missing binary (via `chromium.executablePath()`
+ a filesystem check, without attempting a launch) and throws an actionable
error naming this exact command, instead of surfacing a raw, confusing
Playwright launch stack trace.

**Origin-scoping is mandatory, not optional — the single most important
property of this module.** A real Playwright `storageState` file is not
scoped to one site: it's whatever cookies/localStorage existed in the
browser profile it was exported from, which can span many unrelated sites
(verified live during this mechanism's design: one real file spanned 23
origins, including Google/Clerk SSO, alongside the actual target source).
Every caller supplies a **required** per-source origin allowlist (bare
domains); `withBrowserSession()` filters the loaded storageState's
`cookies[]`/`origins[]` down to only entries matching that allowlist —
via exact-hostname-or-proper-subdomain matching, never a substring check —
**before** constructing the browser context. A raw, unfiltered storageState
file is never passed into `browser.newContext()`.

**The per-source allowlists themselves live in one shared registry, not
inline per adapter:** `src/lib/sources/origins.ts` exports
`SOURCE_ORIGINS: Record<string, readonly string[]>`, keyed by each source's
registered `Source.id` (e.g. `{ gofractional: ["gofractional.com"], ateam:
["a.team", "platform.a.team"], wellfound: ["wellfound.com"] }`). Every
browser-session adapter (`gofractional.ts`/`ateam.ts`/`wellfound.ts`)
themselves and the session-capture mechanism (`src/lib/auth/*`, capturing a
fresh `storageState` via a guided in-app login flow) read the same
`SOURCE_ORIGINS` entry for a given source — a single source of truth so the
scope an adapter actually fetches with and the scope the capture flow
persists to disk can never silently drift apart. Values are `readonly`,
TypeScript-enforced, to guard against accidental in-place mutation by any
consumer.

**Headed only.** `withBrowserSession()` launches Chromium with
`headless: false` and only that mode — live testing during this
mechanism's design confirmed both target sites (GoFractional, A.Team) fail
authentication in headless mode regardless of session validity (most
likely bot detection). Headless is a deliberate future addition, not a
fallback this mechanism silently attempts.

**Cleanup is owned centrally**, not left to each adapter: the caller gets a
`page` via a callback (`withBrowserSession(options, async (page) => {...})`),
and `context.close()`/`browser.close()` run in `finally` blocks on every
exit path — success, the caller's callback throwing, or the auth-failure
predicate (below) returning false.

**Auth-failure detection is per-source, not a shared generic heuristic.**
Each adapter supplies its own `isAuthenticated(page): Promise<boolean>`,
checked after navigation to the source's URL; this module deliberately does
not hardcode any "contains Sign In"-style DOM text match (too easy to get
false positives/negatives across different sites). A `false` result throws
a specific "session expired/invalid for source X, re-authenticate" error —
never a silent empty result, matching the no-silent-zero rule above. No
error or log line in this module ever includes scraped DOM/page content —
only URLs, file paths, and fixed diagnostic strings.

**Path resolution reuses, not duplicates,** `src/lib/config/load.ts`'s
`env:` convention: `resolveEnvString()` (exported from `load.ts`) resolves
a `SourceConfig.settings` value that may be a literal storageState path or
an `env:VAR_NAME` reference. File existence/JSON-validity/shape validation
is new work this module owns — `load.ts`'s `env:` resolution only
substitutes a string, it never touches the filesystem.

**Encrypted at rest, migrate-on-read (`encrypted-local-storage` epic,
`session-file-encryption` story).** `readStorageStateFile()`'s internal
read is layered UNDERNEATH origin-scoping, not a replacement for it: it
detects the on-disk format via `isEncryptedEnvelope()`, decrypts an
already-encrypted file before parsing (no further write), or parses a
legacy plaintext file as-is AND immediately migrate-writes it encrypted —
reusing `session-capture.ts`'s exported `writeStorageStateAtomically()`
rather than a second, duplicated atomic-write implementation (see that
module's own section below). `filterStorageStateToAllowlist()` still runs
**after** decryption, in the exact same position, with the same
safety-critical semantics — encryption is a storage-layer concern, entirely
orthogonal to the origin-allowlist filter. A corrupted/tampered encrypted
file throws vault.ts's `VaultTamperError`, re-thrown with an actionable,
session-file-specific message, same pattern as `config.json`/`.env`.

**Bootstrapping a storageState file** can be done manually (log in once with
a headed Playwright browser against the target site, save its storage state
to a file, reference that path from `SourceConfig.settings`) — or, as of the
`session-capture-ui` epic, via the guided in-app capture flow described next.

### Session-capture mechanism (`src/lib/auth/session-capture.ts`)

The UI-driven counterpart to the manual bootstrapping step above: a
start/finish/cancel flow that drives a real headed Chromium window through
a login and writes the result directly into the same plain storageState-file
format `withBrowserSession()` already consumes — no redesign of that module
needed. This is a **separate module**, not an edit to `browser-session.ts`;
it reuses two of that file's exports as-is (`filterStorageStateToAllowlist()`,
`checkChromiumAvailable()`) and its `StorageState` type shapes.

**The epic's single highest-novelty piece:** it holds a live Playwright
`Browser`/`BrowserContext` handle in server memory across separate Next.js
Server Action invocations, bridging an indeterminate human-paced login
interval — `startCapture()` launches the browser and returns immediately;
`finishCapture()`/`cancelCapture()` arrive later, invoked by a separate
request once the human has (or hasn't) finished logging in.

**`globalThis`-pinned state map — non-negotiable, not a plain module-level
variable.** The in-flight-captures `Map` is stored as
`(globalThis as any).__gigradarCaptures ??= new Map()`, never as a plain
`const captures = new Map()` at module scope. Next.js dev's Hot Module
Reloading re-evaluates a module on **any** edit to it or its import chain —
a far more common event during active development than a full server
restart — which would silently reset a plain module-level Map and orphan
any in-flight capture (the live Chromium process would keep running,
invisibly, until its own idle timeout — itself scheduled by the
now-discarded module instance — eventually closes it, with no error ever
surfacing). This is the same `globalThis`-pinning idiom commonly used for
DB client singletons in Next.js dev (e.g. the standard
Prisma-client-in-Next-dev pattern): `globalThis` itself survives a module's
HMR re-evaluation within the same Node process, so `??=` finds and reuses
the existing Map instead of replacing it. Verified directly by test — see
below.

**Flow:**
- `startCapture(sourceId, loginUrl)`: calls `checkChromiumAvailable()`,
  launches a **fresh** headed Chromium context (`headless: false`, no
  `storageState` passed into `newContext()` — this *creates* a session via
  a real login, it never consumes/replays an existing one), navigates to
  `loginUrl`, and returns a `crypto.randomUUID()`-keyed `captureId`
  immediately — the human logs in at their own pace after this call
  returns. Registers a `browser.on("disconnected", ...)` listener (cleans
  up promptly if the user closes the actual browser window directly,
  instead of via the app's UI) and a 10-minute idle `setTimeout` (closes
  the browser and evicts the entry if neither `finishCapture()` nor
  `cancelCapture()` arrives first — an accepted v1 bound on process leakage,
  not a full sweep system).
- `finishCapture(captureId)`: throws a specific "not found or already
  expired" error if the id isn't a live entry. Otherwise reads
  `context.storageState()`, filters it through
  `filterStorageStateToAllowlist()` against `SOURCE_ORIGINS[sourceId]` (the
  same shared registry `gofractional.ts`/`ateam.ts` read — see above), and
  **sanity-checks the result before writing anything**: if the filtered
  storageState has zero cookies, it throws a specific "capture produced no
  usable session" error and writes nothing. This check exists because
  `filterStorageStateToAllowlist()` was only ever proven against
  already-known-good manually-captured files; a fresh OAuth/SSO login could
  legitimately store its needed token on an origin outside the allowlist,
  and silently writing a broken-but-non-empty file as "success" would be
  worse than an explicit, actionable failure. On success, the filtered
  result is written **atomically and encrypted** — a temp file in the same
  directory, its content passed through `vault.ts`'s `encrypt()`, then
  `fs.renameSync` onto the final path, never a direct write — to
  `<getDefaultDataDir()>/<sourceId>-session.json`, mode `0600`, overwriting
  any prior capture for that source; the browser is then closed and the
  entry removed.
- `cancelCapture(captureId)`: closes the browser and removes the entry,
  writing nothing. Idempotent — cancelling an id that's already
  finished/timed out/disconnected is a silent no-op, since a UI "Cancel"
  click can legitimately race any of those.

**Encrypted at rest (`encrypted-local-storage` epic, `session-file-encryption`
story — the epic's final consumer story).** `writeStorageStateAtomically()`
(the atomic temp-file+rename+`0600` write described above) is **exported**
from this module specifically so `browser-session.ts`'s
`readStorageStateFile()` migrate-on-read path can reuse the exact same
discipline instead of a second, duplicated implementation — see that
module's section above. It ensures the vault key exists first via
`getOrCreateKey(hasAnyEncryptedFile)` (`hasAnyEncryptedFile`, from
`src/lib/config/load.ts`, now scans `config.json` OR `.env` OR every
`*-session.json` file in the session-state directory — session filenames
are dynamic, one per configured browser-session source, so this can't be a
single fixed-path check the way `config.json`/`.env` are), then passes the
serialized storageState JSON through `encrypt()` before it ever touches
disk. A captured session file's raw bytes on disk are always an encrypted
vault envelope, never plaintext — same `VaultKeyLostError`/`VaultTamperError`
non-silent-failure contract as `config.json`/`.env`.

**No debug capture, ever — a hard constraint on this code path, not a
default to reconsider later.** The launched context has tracing, HAR
recording, video, and console/network event logging all explicitly off:
`chromium.launch()` is called with nothing beyond `headless: false`, and
`browser.newContext()` with no options at all — no `recordHar`,
`recordVideo`, `tracing.start()`, or `page.on("console"|"request"|...)`
anywhere in this module. Any future debug aid here could persist
credential-bearing form data (the user's actual login page) to disk, which
this module's threat model treats as unacceptable regardless of how useful
the debug data might be.

**Test coverage worth calling out specifically** (see
`src/lib/auth/__tests__/session-capture.test.ts`): the `globalThis`-pinning
claim is proven, not just asserted — a test starts a capture via one
module reference, calls `vi.resetModules()` to force a fresh re-import (the
same re-evaluation HMR performs), and confirms the SAME capture is still
completable via the newly-imported module's own `finishCapture()`. The
10-minute idle timeout is proven with `vi.useFakeTimers()` +
`vi.advanceTimersByTimeAsync()` — asserting the mocked browser's `close()`
was actually called and a subsequent `finishCapture()` throws "not found",
not just that a timer was scheduled. The atomic-write and zero-cookie
sanity check are both proven to write nothing (and leave no stray temp
file) on failure.

**A real bug this mocked suite could not have caught, found and fixed
during the `session-capture-ui` story's own real-browser verification (see
"The config editor" below):** `finishCapture()`/`cancelCapture()`/the idle
timeout originally called `browser.removeAllListeners("disconnected")`
before `browser.close()`. Against the mocked `Browser` in
`session-capture.test.ts` that's harmless — but against a REAL Playwright
`Browser`, `removeAllListeners("disconnected")` also strips Playwright's
own internal "disconnected" listener that `close()` itself depends on
internally to ever resolve, so `close()` hangs **forever**. Confirmed live,
twice, with a minimal reproduction outside this codebase before touching
the fix. The fix: `CaptureEntry` now also stores the exact listener
function `startCapture()` registered
(`CaptureEntry.disconnectedListener`), and every cleanup path calls
`browser.off("disconnected", entry.disconnectedListener)` — removing only
this module's own listener — instead of `removeAllListeners()`. The mocked
test suite's fake `Browser` now tracks `off`/`removeAllListeners`
separately, and three tests assert `off()` was called with the specific
listener and `removeAllListeners()` was never called, as a regression
guard. Also verified against a real headed Chromium process (not just the
mock) as part of the real-browser integration test described below — this
is exactly the class of bug a fully-mocked-Chromium suite structurally
cannot catch on its own, which is why that separate, opt-in real-browser
test exists at all.

## Data-integrity rules (non-negotiable)

1. **Real URLs only** — a `Gig.url` is the actual listing, never a disguised search page.
2. **No silent zero** — auth/fetch failures surface as errors, not empty results.
3. **Explainable rejections** — every dropped gig carries the reason(s) it failed the gate.
4. **Submitting follows the owner's policy** — every application is staged as a draft first, and gigradar itself sends nothing except through `evaluateAutoFire()` under `Config.submitPolicy`; an agent applying by its own means asks the same engine through `check_submit`, which is advisory and creates nothing (which may be `manual`, `on-approval`, `graduated` or `auto`; see "Submit policy" below).
5. **No fabricated data** — a source returns what the site actually shows; unknown fields stay unknown, not guessed.

### Deliberate exception: `linkedin.ts` and `robots.txt`

Every other adapter in `src/lib/sources/` either respects the target site's
`robots.txt` (`builtin.ts` deliberately scoped itself down to do so) or
fetches a page with no `Disallow` conflict at all. `linkedin.ts` is the one
deliberate exception: LinkedIn's `robots.txt` disallows everything for
generic/unnamed bots (`User-agent: *` / `Disallow: /`), and this adapter
fetches its public guest job-search page anyway.

This was a conscious, discussed tradeoff, not an oversight. The reasoning:
`robots.txt`'s actual target is bulk/commercial crawling — republishing or
serving scraped data to other people. `linkedin.ts` runs entirely on a
single individual's own machine, on their own schedule, against their own
locally-stored config, and its output is never republished or served to
anyone else — it's the same "assisted, not auto," local-first posture this
whole project is already built on (rule 4 above), just applied to the fetch
step instead of the apply step. A user who enables the `linkedin` source in
their own local `config.json` is doing so with that tradeoff explicit and in
front of them, in this file.

This exception is scoped to this one adapter. It does not change the
`robots.txt`-respecting default for any other adapter, and a new adapter
that wants the same exception should document its own reasoning here rather
than assume this one generalizes.

## Build-out roadmap

- [x] Persistence layer (`src/lib/store/`, SQLite/WAL, delisting detection) — `find-pipeline-foundation` epic.
- [x] Role-area tiering (green/yellow/red) — `find-pipeline-foundation` epic.
- [x] Real `Source` adapters: **braintrust**, **builtin** — `find-pipeline-foundation` epic.
- [x] `config.json` loader (`src/lib/config/`, zod-validated, XDG data directory) — `local-secrets-config-storage` epic.
- [x] `.env` secrets loading + `env:` reference resolution, gitignore verification, example templates (`src/lib/config/`, `config.example.json`, `.env.example`) — `local-secrets-config-storage` epic.
- [x] `fractionaljobs`/`fractionus`/`fractionalfinders` real `Source` adapters (`src/lib/sources/fractionaljobs.ts`, `fractionus.ts`, `fractionalfinders.ts`, all `auth: "none"`) — `adapter-batch-public-boards` epic, `public-fetch-adapters` story. Each mirrors `builtin.ts`'s exact shape: a bare `fetch()` with only `{accept: "text/html"}` (no User-Agent spoofing — live-verified identical either way), regex-over-HTML parsing of `/jobs/<slug>` cards, and the same two-tier throw/return-`[]` split (throw on a genuine page-shape failure — container missing, or cards present but none parse; return `[]` on a page that loads fine with legitimately zero current listings, e.g. FractionalFinders' small board). `rate`/`weeklyHours` are left `undefined` on all three — none of these boards reliably publish them. Live-verified: 63/53/8 real per-listing URLs returned respectively (see each file's own header comment and this story's fixture-based tests, `src/lib/sources/__tests__/fractionaljobs.test.ts`/`fractionus.test.ts`/`fractionalfinders.test.ts`).
- [x] Remaining sites, including gun.io, no longer need a hand-written `Source` adapter at all — the `llm-custom-sources` epic below lets an owner add ANY site (gun.io included) purely through config. gun.io itself has not been live-verified through this mechanism yet (that requires the owner's own account if it turns out to be login-gated); the mechanism covers it without any new code either way.
- [x] Auth/session manager mechanism — `src/lib/auth/browser-session.ts` (origin-scoped, headed-Chromium, storageState-backed) — `browser-session-auth` epic. Real session-based adapters that consume it are separate, later stories in the same epic.
- [x] `go-fractional` real `Source` adapter (`src/lib/sources/gofractional.ts`, `auth: "browser-session"`) — `browser-session-auth` epic, `gofractional-adapter` story. Live-verified against the real `https://www.gofractional.com/jobs` board via the hive's valid session: real listings, real `/job/{slug}` per-listing URLs, DOM-scraped (no accessible JSON API observed).
- [x] `a.team` real `Source` adapter (`src/lib/sources/ateam.ts`, `auth: "browser-session"`) — `browser-session-auth` epic, `ateam-adapter` story — **shipped with live verification explicitly deferred.** Code and fixture-based unit tests (`src/lib/sources/__tests__/ateam.test.ts`) are complete and pass: origin-scoped allowlist (`a.team`, `platform.a.team` only), a source-specific auth-failure predicate matching A.Team's REAL, live-observed sign-in-page shape (title exactly "Sign In", body containing both "Continue with Google" and "Continue with Github" — confirmed live during this epic's planning, see `.pHive/epics/browser-session-auth/docs/research-brief.md` §7), and throw-on-failure. UNLIKE `gofractional.ts`, the Mission Control board's listing/DOM structure was **never live-observed** — the stored A.Team session was confirmed logged out during planning, in both headless and headed modes, against both `mat.json` and the broader `gf.json` (a data/credential problem, not a mechanism problem). The scraping logic and its fixture are therefore **structure-derived, not live-captured** (see `ateam.ts`'s and `ateam.test.ts`'s file-level comments for the exact assumptions — URL shape, field names, selectors — that need re-verification).
  - **Standing follow-up, owned by the project owner (mdostal), not tracked as a story:** re-authenticate A.Team (fresh interactive Google/Github OAuth login, e.g. via `playwright-cli -s=X open --headed` + manual login + `state-save`, per this epic's design-discussion §6) and run the adapter against a real session. This confirms — or corrects — the structure-derived scraping assumptions above and produces the first live-verified `Gig[]` output for this source, the same live-verification bar `go-fractional` already cleared. This is explicitly NOT part of the `ateam-adapter` story's completion gate (see that story's acceptance criteria) and must not be read as the adapter being blocked or incomplete.
- [x] `wellfound` real `Source` adapter (`src/lib/sources/wellfound.ts`, `auth: "browser-session"`) — `adapter-batch-public-boards` epic, `wellfound-adapter` story (the epic's final story). Follows `gofractional.ts`'s/`ateam.ts`'s session/origin-scoping pattern (`wellfound.com` only, its OWN dedicated `<sourceId>-session.json`, never reusing gofractional's or ateam's) but with genuinely NEW extraction logic per this story's explicit design decision: a recursive walk of the page's `<script id="__NEXT_DATA__">` JSON tree looking for `title`/`slug`-keyed objects, not a DOM/CSS-selector scrape — confirmed by direct code read during planning that `gofractional.ts`'s flat-selector `page.evaluate()` shape doesn't fit Wellfound's client-rendered Next.js state tree. **Shipped with a confirmed, actively-broken target-URL finding, flagged loudly rather than hidden:** this story's two prescribed role-board URLs (`/role/l/chief-technology-officer`, `/role/l/vp-of-engineering`, ported from the legacy tool) were live-verified, with zero session/cookies involved, to both return a genuine HTTP 404 today — re-checked against eight different `/role/l/<slug>` paths, all 404, with the whole URL scheme appearing to have been retired in a Wellfound site restructuring since the legacy tool was built (`robots.txt` now disallows crawling `/*?role=*`, hinting the live role-filter moved to a query-string shape). What IS genuinely live-confirmed: the real `/login` route (`https://wellfound.com/login`, registered in `SOURCE_LOGIN_URLS`, title exactly "Log In | Wellfound", body containing "Continue with Google") and the `__NEXT_DATA__` script-tag mechanism itself. The job-listing JSON shape could NOT be captured live (the role URLs 404; a public company-jobs page fetch was blocked by a Cloudflare Turnstile challenge) — `src/lib/sources/__tests__/fixtures/wellfound-next-data.json` is therefore a clearly-labeled SYNTHETIC fixture (a plausible Next.js state-tree shape with title/slug-keyed listing objects at various depths), not a live capture, same class of gap as `ateam.ts`'s structure-derived fixture. Fixture-based unit tests (`src/lib/sources/__tests__/wellfound.test.ts`, 15 tests) cover the recursive walk/dedup/company-extraction, the missing-`__NEXT_DATA__`-tag page-shape-failure path, and the missing-session-file error path.
  - **Standing follow-up, owned by the project owner (mdostal), not tracked as a story:** re-verify Wellfound's CURRENT correct role/board URL(s) (the `/role/l/<slug>` scheme this story ported from the legacy tool is confirmed dead) live, update `wellfound.ts`'s `ROLE_URLS` accordingly, complete a real Capture Login for Wellfound's own dedicated session file, and re-verify the recursive walk against the real (not synthetic) `__NEXT_DATA__` job-listing shape once reachable. Not part of this story's completion gate (see its acceptance criteria — deferred to manual verification by design), same posture as A.Team's own standing follow-up above.
  - **`adapter-batch-public-boards` epic complete** — all four planned adapters (fractionaljobs, fractionus, fractionalfinders, wellfound) now exist.
- [x] Next.js config UI: add sources, set needs, view the shortlist + rejection reasons (the dashboard the current scripts render statically) — `dashboard-config-ui` epic, **shipped**. App-router foundation (`app-foundation` story), the results dashboard (`dashboard-results-view` story), the secret-safe write path (`config-write-path` story, `src/lib/config/save.ts`), and the config-editing form itself (`config-editing-ui` story, `src/app/config/`) are all built — see "Running the dashboard" and "The config editor" below, and "How to configure gigradar" for the new-user pointer.
- [x] Cron runner + observable run-logs: `npm run scheduler` (`src/scheduler/index.ts`), `croner`-driven, `Profile.timezone`-aware, with per-source exponential backoff (`src/scheduler/backoff.ts`) and a real macOS `launchd` template (`docs/scheduler-launchd-template.plist`) — `scan-scheduler` epic. See "Scheduler" below.
- [x] Assisted-apply drafting foundation: `Config.applyProfile`, the `application_drafts` table, `apply/draft.ts`'s `generateDraft()`, and a real `stageApplication()` (`src/lib/apply/runner.ts`) — `assisted-apply-drafting` epic, `draft-generation-foundation` story. See "Assisted-apply drafting" below.
- [x] Draft review/approve UI: a new `/drafts` page (full editable content, Approve/Reject, and — once approved — the real gig URL + a copy-ready draft + "Mark submitted"), plus a tier-gated "Generate draft" button on the dashboard — `assisted-apply-drafting` epic, `draft-review-ui` story (the epic's final story, now complete). See "The draft review/approve UI" below.
- [x] Tests for the gate engine and the new persistence/tiering/adapter modules (43 tests, `npm test`) — golden fixtures per rule, fixture-based adapter tests, zero live-network calls in the automated suite.
- [x] Origin allowlist registry extracted to `src/lib/sources/origins.ts` (`SOURCE_ORIGINS`) — `session-capture-ui` epic, `origin-registry-extraction` story. Single source of truth shared by the adapters and the session-capture mechanism below.
- [x] Session-capture mechanism (`src/lib/auth/session-capture.ts`, start/finish/cancel, `globalThis`-pinned in-flight state, atomic writes) — `session-capture-ui` epic, `session-capture-mechanism` story — see "Session-capture mechanism" above.
- [x] Role-area templates: five starter `RoleAreaConfig` templates
  (Fractional CTO/COO/CFO/CMO/CPO, `src/lib/config/role-templates.ts`) plus
  a "Start from a template" picker in `/config`'s Role area section —
  `role-templates` epic, `role-templates` story. See "Role-area templates"
  above.
- [x] Guided session-capture UI — a "Capture login" button per browser-session-auth source in `/config`, driving `startCapture`/`finishCapture`/`cancelCapture` via three Server Actions and auto-writing the captured path into that source's `settings.sessionStatePath` — `session-capture-ui` epic, `session-capture-ui` story. See "The config editor" below (its "Session capture" subsection) for the full flow. Real-headed-browser-verified end to end using a local, non-real-site login target (see that subsection for exactly what was and wasn't verified this way). The pre-existing manual `playwright-cli`/scripted-Playwright bootstrap path (see "Session-capture mechanism" above, "Bootstrapping a storageState file") remains documented as a fallback — not removed, not deprecated, just no longer the only path.
- [x] AES-256-GCM vault primitives (`src/lib/security/vault.ts`, `src/lib/security/key-path.ts`) and encryption-at-rest, with transparent migrate-on-read for legacy plaintext files, across all three local secret/state file locations — `config.json`, `.env`, and every captured `<sourceId>-session.json` — `encrypted-local-storage` epic, `vault-module` + `config-json-encryption` + `env-encryption` + `session-file-encryption` stories (the epic's full scope, now complete). See "Config loading", "Writing config.json", "`browser-session` mechanism", and "Session-capture mechanism" above. The vault key lives in a directory tree deliberately separate from the data it protects (`XDG_CONFIG_HOME`/`~/.config/gigradar/key`, never alongside `XDG_DATA_HOME`); losing it is real, accepted, non-silent data loss — `getOrCreateKey()`'s `hasAnyEncryptedFileFn` (`hasAnyEncryptedFile()` in `load.ts`) checks `config.json` OR `.env` OR any file in the session-state directory before ever minting a fresh key, throwing `VaultKeyLostError` rather than silently orphaning already-encrypted data.
- [x] Electron desktop runtime mode (`electron/main.ts`, `npm run electron`) — `electron-wrapper` epic, `electron-wrapper` story. Spawns the existing `npm run start` as a child process, polls for readiness, opens a `BrowserWindow`; server code never runs inside Electron's own process. See "Two runtime modes: browser vs. Electron" above. Live-verified end to end on the owner's real machine.
- [x] `linkedin` real `Source` adapter (`src/lib/sources/linkedin.ts`, `auth: "none"`) — fetches LinkedIn's public, server-rendered guest job-search page (`/jobs/search/?keywords=...`), zero cookies/authentication required — live-verified both via a real headed browser and a bare cookieless `fetch()`. Deliberately does NOT check LinkedIn's `robots.txt` (see "Deliberate exception: `linkedin.ts` and `robots.txt`" above for the full rationale) — the one adapter in this project that doesn't respect it. `rate`/`weeklyHours` are left `undefined` (LinkedIn's guest cards show neither); real per-listing URLs with ephemeral tracking query params stripped.
- [x] Graduated auto-fire trust system (`graduated-auto-fire-trust` epic) — real, per-`(sourceId, tier)` submission automation, off by default and earned rather than flipped on: `Config.autoFire` (a global `killSwitch` plus per-pair `{enabled, minApprovals, dailyCap}` rules), `src/lib/apply/autofire.ts`'s `approvedCount()`/`isGraduated()` (pure computation over real `application_drafts` approval history — never a separate, driftable counter) and `evaluateAutoFire()` (the full 6-step decision tree: kill switch → rule exists → enabled → graduated → a `SubmitAdapter` is registered → the 5 default checks — tier=green, in-band rate, draft-content sanity, freshness/not-delisted, daily fire cap; `Config.submitPolicy` now selects between this and the other submit modes, see "Submit policy"), an append-only `autofire_decisions` audit table (every evaluation logged, fired or not, with the rule snapshot in effect at decision time), a `SubmitAdapter` registry (`src/lib/submit/adapter.ts`, mirrors `Source`'s registration pattern) with a double-submit safety net (`application_drafts.status` gains `'submitting'`, `markDraftSubmitting()`/`markDraftFailed()`), scheduler wiring (`runAutoDraft()` attempts auto-fire right after a successful draft, fully isolated per-gig try/catch), and a `/config` Auto-fire section (kill switch, rule editor, on-demand "N/minApprovals approved" trust-status check). **The first real `SubmitAdapter` (GoFractional) is paused, not shipped** — live-verified with the owner directly that GoFractional's job-detail page still shows a Cloudflare verification challenge even from a real, authenticated, human-worked session; "no `SubmitAdapter` registered" is the correct, safe, fully-tested terminal state every pair reaches today. See `.pHive/epics/graduated-auto-fire-trust/stories/gofractional-submit-adapter.yaml`'s `pause_note` for the live-verified finding and a likely real fix (a persistent, console-attached browser session, structurally referenced from the owner's prior tool) flagged for a future story.
- [x] Severity-tiered issue signaling (`notifications-epic`) — a durable, deduped `issues` store (`src/lib/notify/issues.ts`: `raiseIssue()`/`resolveIssue()`/`listIssues()`, `warning`/`error`, dedupe-on-`(source, title)` against already-open issues only, reusing `src/lib/notify/desktop.ts`'s existing best-effort desktop notification unmodified) wired into three real, already-existing failure paths — the scheduler's per-source fetch errors, `runAutoDraft()`'s drafting failures (both `warning`), and `attemptAutoFire()`'s evaluation/submit failures (`warning`/`error` — a real submission attempt failing is a materially bigger deal) — plus a `/issues` dashboard page and a nav badge (`src/app/issues-badge.ts`, pure/tested: hidden at zero open, amber for warnings-only, red whenever any error is open). This is the general "flag it, don't fail silently" mechanism the owner asked for after the GoFractional Cloudflare-verification finding above — the paused submit adapter itself will report through this once it resumes. Also fixed a real regression this epic's own testing caught live: several pre-existing scheduler tests were silently writing fixture rows to the real production database once `runAutoDraft()`'s new call site gave their store-unaware error mocks a real side effect — `vitest.setup.ts` now sets a global throwaway `XDG_DATA_HOME` default (not `GIGRADAR_DB_PATH`, which would have conflicted with `src/mcp/__tests__/server.test.ts`'s own child-process isolation) so no test can touch the owner's real database again, even incidentally.
- [x] True 1-click macOS installer + real auto-update (`tauri-installer` epic, 4 stories) — a third runtime mode alongside browser/Electron: a real, double-clickable `.app`/`.dmg` (`src-tauri/`). `tauri-bare-packaged-app`: the Tauri shell spawns a bundled, PINNED Node sidecar (never Node-SEA/`pkg`-compiled — native-binding robustness for `node:sqlite`/Playwright, a deliberate deviation from Tauri's own official sidecar tutorial, documented in `src-tauri/src/lib.rs`) running gigradar's `.next/standalone` server, polls for real TCP readiness, and only then opens a window — same "no window before the server is confirmed up" discipline as "Two runtime modes" below. `tauri-chromium-sidecar`: Playwright's Chromium bundled too, zero code changes needed in `browser-session.ts` (`PLAYWRIGHT_BROWSERS_PATH` transparently respected, live-verified). `tauri-ci-release-pipeline`: `.github/workflows/tauri-release.yml` — pushing a `vX.Y.Z` (prod) or `vX.Y.Z-dev.N` (dev channel) tag builds and publishes a `.dmg` to GitHub Releases via `tauri-action`. **Two distinct "signing" concepts, easy to conflate:** the update BUNDLE carries a real Tauri-updater ed25519 signature (the local test keypair described below, verified by `tauri-plugin-updater` before applying an auto-update) — that part is real and working. The `.app`/`.dmg` itself is **not** Apple-code-signed or notarized (no Apple Developer ID certificate configured) — it's ad-hoc signed only, so macOS Gatekeeper still blocks first launch with the standard "unidentified developer" dialog; `xattr -cr /Applications/gigradar.app` clears the quarantine flag and lets it run (or right-click → Open once from Finder). Real Apple signing/notarization is a later, owner-gated step (needs the owner's own Apple Developer Program enrollment), same class of gate as Google OAuth client credentials — not something this repo/assistant can self-serve. Documented for installers in README.md's Install section, `docs/index.html`'s Install step, and every release's own notes (`tauri-release.yml`'s `releaseBody`).

**`macos-adhoc-codesign` fix (2026-08-17, shipped in v0.24.1):** through v0.24.0, `bundle.macOS` had no `signingIdentity` configured at all, so tauri-bundler never ran `codesign` over the finished `.app` — the ONLY signature present was the bare per-binary linker-adhoc signature Xcode/Rust's linker auto-applies to every arm64 Mach-O (a hard requirement on Apple Silicon), which carries no bundle-level `_CodeSignature/CodeResources` seal at all. `codesign --verify --deep --strict` failed outright on that ("code has no resources but signature indicates they must be present"), and macOS surfaced this as **"gigradar.app is damaged and can't be opened"** — Gatekeeper correctly detecting a genuinely malformed signature, not merely an absent one, and NOT offering the usual bypass. Setting `bundle.macOS.signingIdentity: "-"` makes tauri-bundler run a real `codesign --deep` ad-hoc pass over the whole bundle after all resources are staged, producing a proper resource seal (live-verified against the actual v0.24.1 `.dmg`: `codesign --verify --deep --strict` now returns "valid on disk, satisfies its Designated Requirement" with `Sealed Resources version=2 rules=13 files=3065`, vs. `Sealed Resources=none` before). This does **not** add a real Developer ID signature — `spctl -a` still (correctly) rejects it, same as any non-notarized app — so the `xattr -cr` step above is still required; the fix only downgrades the failure mode from an unrecoverable "damaged, move to Trash" dialog to the standard, bypassable "unidentified developer" one.

**`dynamic-server-port` fix (2026-08-17; superseded by PANT-4783, see "The local address"):** both `src-tauri/src/lib.rs` and `electron/main.ts` hardcoded `127.0.0.1:3000` for the spawned/bundled server with no override, so any other local service already holding port 3000 (a common collision — plenty of dev tooling defaults to it) made gigradar fail to start outright, no workaround short of freeing the port. Both now call a `resolve_server_port()`/`resolvePort()` helper (`src-tauri/src/lib.rs`, `electron/server-ready.ts`) that PREFERS port 3000 (or a `GIGRADAR_PORT` env override) — so a stable, once-registered Gmail OAuth redirect URI (see below) keeps working across launches — but falls back to an OS-assigned free port (bind to port 0, read back what the OS assigned, drop the listener; small accepted TOCTOU race between releasing that probe socket and the real server binding it, same class of risk this codebase already accepts elsewhere, e.g. `session-capture.ts`'s sanity-check-before-write) rather than refusing to start. A fallback logs/dialogs a warning, since it breaks Gmail OAuth for that session (see `docs/gmail-oauth-setup.md`'s `GIGRADAR_PORT` escape hatch). `src/lib/auth/oauth2.ts`'s `REDIRECT_BASE_URL` was also de-hardcoded — it now reads the running server's own `process.env.PORT` (set by whichever of the above spawned it) rather than a bare `"http://127.0.0.1:3000"` literal, so the OAuth redirect URI always matches whatever port the server actually bound to.

**`port-free-check-connect-not-bind` fix (2026-08-17, shipped in v0.25.1; superseded by PANT-4783):** the `dynamic-server-port` fix above still shipped a real bug — both `is_port_free()` (`src-tauri/src/lib.rs`) and `isPortFree()` (`electron/server-ready.ts`) checked whether a port was free by attempting to **bind** it. Live-verified this gives a false positive on macOS against a real, already-listening third-party process: `TcpListener::bind()` sets `SO_REUSEADDR` on Unix by Rust's own std default, and `net.Server.listen()` behaves the same way by Node's own default — both succeeded binding a port a real, unrelated, already-running local service was actively listening on. Concretely, this meant the packaged app could believe its preferred port was free, hand it to its own sidecar, and build its window pointed at that port — which was still actually answering as the OTHER service, so the gigradar window loaded that service's page instead of gigradar's own. Root-caused by directly binding against a real conflicting listener on a real machine and observing the false `Ok` result, not guessed at. Fixed by switching both checks to a **connect** attempt instead: a live listener always accepts a connection, a genuinely free port always refuses one (`ECONNREFUSED`) — verified correct against the same real conflicting listener before shipping. Rust unit tests added (`src-tauri/src/lib.rs`'s `#[cfg(test)] mod tests`) reproducing the exact regression with a real `TcpListener`, so it can't silently regress again.

**`macos-jit-entitlements` fix (2026-08-17, shipped in v0.25.1):** a SEPARATE, more severe bug discovered while live-verifying the fix above against the actual CI-built, ad-hoc-signed `.dmg` (not a local unsigned build, which had been masking this): the bundled Node sidecar crashed immediately on launch with `SIGTRAP`/`EXC_BREAKPOINT` inside V8's own initialization (`pthread_jit_write_protect_np`, inside `v8::internal::ThreadIsolation::Initialize` — confirmed via the real macOS crash report at `~/Library/Logs/DiagnosticReports/node-*.ips`, not guessed). Root cause: the `macos-adhoc-codesign` fix above (which started running `codesign` over the whole bundle) means every binary in the bundle is now a signed, hardened-runtime-eligible process — and on this platform, a signed process without the right entitlements is blocked from toggling W^X memory permissions, which is exactly what V8's JIT needs to do at startup. Fixed by adding `src-tauri/entitlements.plist` (`com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory`, `com.apple.security.cs.disable-library-validation` — the last also needed for the bundled `node:sqlite`/Playwright native addons to `dlopen` under the same hardened-runtime restriction) and wiring it via `bundle.macOS.entitlements` in `tauri.conf.json`. Live-verified against a real locally-built, fully-signed `.app` (`codesign --verify --deep --strict` passing, entitlements confirmed present via `codesign -d --entitlements -`): the sidecar now starts and serves real content on its resolved port, where before it crashed before ever listening on anything.

`tauri-real-auto-update`: `tauri-plugin-updater` wired entirely from the Rust side (`src-tauri/src/updater.rs`) — a native tray menu ("Check for Updates", "Update channel: Dev/Prod", "Quit"), checking on launch and on demand. Channel preference is a small sibling file next to gigradar's own data dir (installer-level state, not `Config`), defaulting to prod. Prod's endpoint uses GitHub's own "latest release" alias (only resolves non-prerelease tags); dev's endpoint is a `latest.json` kept current on a dedicated `dev-manifest` branch the release workflow overwrites, since GitHub has no "latest prerelease" equivalent — the actual signed update bundle stays a normal, permanent release asset, only that pointer needs to be overwritable. Live-verified end to end: a real installed build detected and applied a real published update, channel preference intact across the update-triggered restart. Signed with a local test keypair (`npx tauri signer generate`) for now — the real production signing key is a later, owner-gated step (Portunus-vaulted).
- [x] App icon picker (`icon-picker` story) — `Config.appIcon` (optional, defaults to `"iso-radar"`), an id into `src/lib/app-icons.ts`'s `APP_ICONS` registry (the original hand-drawn `"classic"` mark plus 10 Gemini-generated candidates). Drives the web app's favicon (`layout.tsx`'s `generateMetadata()`, reading raw config server-side) and a small nav-header mark, plus the desktop app's bundle icon (`src-tauri/icons/`, regenerated from the same source via `npx tauri icon`). A visual picker grid lives in `/config`'s new "Appearance" section, with a link to vote/suggest more on GitHub Discussions.
- [x] Dashboard table rebuilt on TanStack Table (`src/app/dashboard-client.tsx`) — replaces the prior hand-rolled `<table>` + top filter panel. Every column now has both a sort control and its own filter control in the header: independent title/company text filters (previously one combined search box), tier/source/status filters, a min-rate threshold, a max-weekly-hours threshold, and a seen-within-window preset (24h/7d/30d) — the last three genuinely new. Sorting reuses `dashboard-sort.ts`'s `compareByField()` domain logic (tier/status rank, nullable-last, stable) unchanged via a thin `sortingFn` adapter.
- [x] LLM+Playwright profile-assist, 3 autonomy modes (`profile-assist` epic) — `src/lib/apply/profile-suggest.ts` (single-shot suggest) and `src/lib/apply/profile-assist-loop.ts` (multi-turn `guided`/`full-auto` tool-use loop, ref-validated click/fill), at `/profile-assist`. See "LLM+Playwright profile-assist" below.
- [x] MCP server (`agent-integration` epic) — `src/mcp/server.ts` (`npm run mcp`), tools over stdio (PANT-1556 extended the original 5; MCP Apps, content, applications, submit policy and answer memory since). See "Agent integration: MCP server" below and [`docs/mcp-setup.md`](./mcp-setup.md).
- [x] Pantheon adapter (`pantheon-adapter` story, PANT-1207) — `/api/pantheon/*`: trigger a run, read its status, read the shortlist with per-rule reasons, stage a draft and request policy-controlled submission; credentials via Pantheon's secrets facade. See "Pantheon adapter" below and [`docs/pantheon-adapter.md`](./pantheon-adapter.md).
- [x] Real-Chrome spawn-then-attach + Portunus session backend + LLM capture-readiness check (`oauth-session-capture-v2` epic) — `src/lib/auth/real-chrome.ts`, `src/lib/auth/session-backend.ts`, `src/lib/auth/capture-guidance.ts`. Fixes Google OAuth rejecting Capture Login under `chromium.launch()`'s automation fingerprints. See "Real-Chrome sessions + Portunus backend" below.
- [x] Custom, config-only LLM-driven `Source` adapters (`llm-custom-sources` epic) — `SourceConfig.kind: "custom-llm"`, `src/lib/sources/custom-llm-source.ts`, `src/lib/sources/custom-source-recipe.ts` (cached-selector-recipe fast path, LLM-derivation fallback), a "Custom (LLM)" toggle + "Test extraction now" in `/config`. The core/user-layer boundary fix this doc's own opening rule has been pointing at since the first epic — an owner adds ANY site with zero edits to this repo. See "Custom LLM sources" below.
- [x] Verification-challenge detection + in-UI human co-pilot (`verification-copilot` epic) — `src/lib/sources/verification-challenge.ts`'s `VerificationChallengeError` (wired into `withBrowserSession()`), a distinct `"Needs human verification"` issue, and `src/lib/auth/verification-copilot-session.ts` powering "Open browser to help clear it" in `/issues`. See "Verification-challenge co-pilot" below.
- [x] Opt-in auto-draft-on-scan (`auto-draft-on-scan` epic) — `Config.autoDraftOnScan`, capped per cycle, wired into the scheduler right after a successful scan cycle; reuses `assisted-apply-drafting`'s `generateDraft()`/`stageApplication()` foundation unchanged. See "Scheduler" below.
- [x] Rate-aware match bands, band filter on every gig list, tunable at `/config/match-quality` (rate-band-match-quality epic). See "Match bands, rank buckets and gate reasons" above.
- [x] Rule-based rank buckets with an opt-in AI overlay, settings at `/config/rank-buckets` (rank-buckets epic).
- [x] Per-rule gate reasons in the gig detail panel and the All Gigs ⚠ tooltip (`gate-reasons-in-dashboard` story).
- [x] Axial Search public source (`src/lib/sources/axialsearch.ts`, `auth: "none"`) and a BTG custom-source preset (`src/lib/sources/source-presets.ts`).
- [x] Session keepalive (`src/lib/auth/session-keepalive.ts`): the scheduler opens each browser-session source in `KEEPALIVE_TARGETS` (GoFractional, A.Team, Wellfound) every 10 minutes (`DEFAULT_KEEPALIVE_INTERVAL_CRON`), dwells so the site can refresh its own session, saves the refreshed storageState, and backs off dead sessions. Best effort: a hard server-side expiry still needs a new Capture Login.
- [x] One shared real-Chrome session across Capture Login, the verification co-pilot and profile-assist; unattended scans reach the real-Chrome self-heal tier headlessly; `closeRealChrome()` verifies the process is gone and escalates if not.

## Running the dashboard

`npm run dev` (Next.js dev server) or `npm run build && npm run start`
(production build). Both scripts already carry
`NODE_OPTIONS=--experimental-sqlite` — confirmed (`app-foundation` story) to
thread through Next's own process, not just `tsx`/`vitest`: a Server
Component on `/` calls `listGigs()` from `src/lib/store`, and both `next
dev` and `next build && next start` serve it without a `node:sqlite`/flag
error (only Node's expected one-time `ExperimentalWarning`).

**This computer only.** The server listens on `127.0.0.1` and refuses any
Host that is not one of its own names. This is deliberate: there is no auth
layer, so anyone who could reach the page could read pipeline data and edit
config. There is no option to listen on the network. To use GigRadar from
another device, use its tailnet name (below), T3's remote access or an SSH
tunnel. A tunnel must
use the same port on both ends (`ssh -L 4000:127.0.0.1:4000`), because the
Host check refuses another one; `GIGRADAR_PORT` keeps that port fixed.

### The local address

`npm run dev`, `npm run start`, systemd, Electron and the packaged app all
start `server/start.mjs` (PANT-4783). It follows the local-names contract
([mdostal/vulcan `docs/local-names.md`](https://github.com/mdostal/vulcan/blob/dev/docs/local-names.md));
the contract's own code is copied unchanged into `vendor/local-names/`, and
`server/__tests__/vendor.test.ts` fails when a copy differs from its checksum.

- **Port.** The system picks one at every start. An owner who needs a fixed
  one sets `GIGRADAR_PORT` (environment or the data directory's `.env`),
  passes `--port <n>`, or sets `PORT`. If that port is taken, GigRadar says so
  and starts on a free one.
- **Name.** The first install is `gigradar`, a second one running beside it
  `gigradar-2`, and so on. The name is saved in `local-address.json` in the
  data directory and asked for again at the next start.
- **Front door.** One small proxy per user, shared by every app that follows
  the contract, sends `http://gigradar.localhost` to the current port. If none
  runs, GigRadar starts it; it outlives GigRadar because other apps use it.
  `GIGRADAR_FRONT_DOOR=off` skips it. On macOS and Windows it takes port 80
  when that is free. On Linux port 80 needs a one-time yes from an
  administrator (Vulcan's `scripts/install-front-door --enable-port-80`);
  until then the address is `http://gigradar.localhost:47080`.
- **Without the front door** GigRadar works at its direct address,
  `http://127.0.0.1:<port>`. Desktop windows always use the direct address.
- **Host check.** Every request and every WebSocket upgrade must name
  `<name>.localhost`, or `127.0.0.1`, `localhost` or `[::1]` with the right
  port. Anything else gets `421` before Next.js sees it, which stops a web page
  from reaching GigRadar through a DNS name it controls.
- **Tailnet name (PANT-4812).** With Tailscale and Vulcan's tailnet helper,
  the owner can turn on a private HTTPS address on their tailnet
  (`vulcan local-names tailnet on gigradar`; contract section 9). GigRadar
  registers as `tailnet: identity`: the front door says which Tailscale user
  is asking and signs that with `X-Local-Names-Proof`. `server/start.mjs`
  accepts a tailnet `Host` only with a valid proof for its own entry
  (`fromTailnet` in the vendored `app.mjs`); without one it is `421`, like any
  other foreign Host, and identity headers sent to a local request are
  removed. GigRadar holds one person's data, so it acts only for its owner
  (`server/tailnet.mjs`): `GIGRADAR_TAILNET_OWNER` (environment or the data
  directory's `.env`; read at start, and a value that is not one login lets
  nobody in), else the login that signed in GigRadar's own tailnet
  device. Anyone else the front door lets in, and everyone when no owner is
  known (a device signed in with a tagged key), gets `403` on pages, API
  routes, `/healthz` and WebSocket upgrades. The server still listens on
  `127.0.0.1` only. Without Tailscale nothing changes and nothing is printed.
- **Finding the address.** `node server/address.mjs` prints it
  (`direct` and `pid` print the direct address and the process). In code,
  `src/lib/local-address.ts` gives the same to MCP tools, notices and health
  checks. Never build a link from a port number.

**An install from before this** moves by itself at its first start: it has data
but no `local-address.json`. Its old port (3000, or `GIGRADAR_DASHBOARD_PORT`)
redirects to the same page at the new address for 30 days, so bookmarks keep
working. The redirect is temporary (`307`), so browsers do not remember it.
`GIGRADAR_OLD_ADDRESS=off` ends it sooner. If another program has the old port,
GigRadar leaves it alone and says so. Google sign-in keeps the address it was
registered with: see `docs/gmail-oauth-setup.md`, step 3.

**Webpack/`.js`-extension interop note:** `src/lib/store` (and the rest of
`src/lib`) uses NodeNext-style explicit `.js` extensions on relative imports
(e.g. `export { getDb } from "./db.js"`) even though the files on disk are
`.ts` — required for `tsx`/`vitest`'s ESM resolution. Next's webpack
resolver doesn't map that by default, so `next.config.js` adds a
`resolve.extensionAlias` entry (`{ ".js": [".ts", ".tsx", ".js"] }`) rather
than changing the already-working `src/lib` import style.

## Two runtime modes: browser vs. Electron (`electron-wrapper` epic)

`npm run dev`/`npm run build && npm run start` (above) is the default,
completely unmodified browser mode. As of the `electron-wrapper` epic,
there's a second, optional way to run the exact same app as a native
desktop window:

```
npm run electron
```

This is ONE composed command (`npm run build && electron electron/main.ts`)
— always freshly built, no separate manual build step to forget and end up
running stale code against. It's a developer/technical-setup runtime-mode
choice ("run in browser or in Electron"), not a packaged installer for a
non-technical end user — no `.dmg`/`.exe`, code signing, or auto-update,
explicitly out of scope for this epic.

**How it works (`electron/main.ts`):** the Electron main process never runs
server code itself. It spawns the same `npm run start` script as a genuine
child process (`NODE_OPTIONS=--experimental-sqlite` in its env, same as the
`start` script always carries), waits up to 30 seconds for the
`GIGRADAR_READY {...}` line the server prints once it can answer, and only then
opens a `BrowserWindow` on the direct address in that line. This sidesteps ever needing to know whether Electron's own bundled
Node honors `--experimental-sqlite` the same way a plain `node` invocation
does: Electron's own runtime never touches `node:sqlite` at all, only the
spawned child (the system's own Node) does. `electron/server-ready.ts` holds
the waiting and parsing as a small, Electron-free module, unit-tested in
isolation (`electron/__tests__/server-ready.test.ts`). The packaged app reads
the same line in `src-tauri/src/server_address.rs`.

The desktop shells choose no port: the server does ("The local address"). If
the server exits early or is not ready in time, a native dialog says so instead
of a window that never loads. On window close/app quit
(`window-all-closed` AND `before-quit`, not just the happy path), the
spawned process is killed via its process group (`detached: true` + a
negative-pid `SIGTERM`) — killing just the top-level `npm` process is not
enough, since `npm run start` itself spawns a further `next-server` child
that doesn't reliably receive a signal sent only to the `npm` pid, which
would otherwise orphan a process still squatting on its port for the next
launch.

**Terminal-launched, not double-clickable — a stated constraint, not a
silent assumption.** `npm run electron` inherits a normal shell's `PATH`
(same as `npm run dev`/`start` already require), which the spawned child
needs to resolve `npm`/`node` and which Capture Login's Playwright browser
launch also depends on. A future GUI-launched/packaged app would NOT get
this for free and would need explicit environment-passing if ever built.

Live-verified end to end on the owner's real machine: the real Electron
window opens and renders the real dashboard with real data (the same
`node:sqlite`-backed store `npm run start` serves), quitting the app
leaves no orphaned `next-server` process behind. That run predates
PANT-4783, which changed how the window learns its address.

## The local fallback page (`src/app/page.tsx`, PANT-1559)

The UI is T3 Code threads over the MCP server (`docs/t3-integration.md`).
gigradar itself serves one page for what must work offline or must not
pass through a model, at `/`:

- **Needs you** (`issues/issues-client.tsx`): open issues, the
  verification co-pilot, Retry source.
- **Connections, automation and LLM key** (`config/config-client.tsx`,
  rendered with `sections={["connections", "automation", "llm"]}`):
  Google connection, sources with Capture login, auto-fire rules with the
  kill switch, the apply profile, the LLM key form. The form's draft state
  still carries every `Config` field, so Save writes back the sections
  whose editors are gone unchanged (pinned by
  `tests/e2e/fallback-page.spec.ts`).
- **Gmail** (`config/mail-client.tsx`).
- **Approved drafts** (`fallback/approved-drafts.tsx`): copy-ready text,
  Copy, and Mark submitted (`markSubmittedAction`), the one draft write
  the page keeps.
- **Gigs** (`fallback/gig-rows.ts`): read-only, open green and yellow
  gigs, green first, capped at `FALLBACK_GIG_LIMIT`.

Every gig and draft has an "Open in T3" link (`open-in-t3-link.tsx`,
`src/lib/t3/prompt-link.ts`). The page reads config with
`readRawConfig()` only. Server actions revalidate `/`.

Still served alongside it: `/two`, `/pipeline`, `/gigs/[key]/interview`, `/apply`,
`/applied`, `/content`, `/evals`, `/profile`, `/profile-assist`.

The sections below that describe the dashboard, the giglist, Today, the
`/config` section pages, the setup wizard, `/metrics`, `/issues` and
`/drafts` are history: those routes and their components were removed in
PANT-1559. They stay because the `src/lib` behaviour they explain
(gating, bands, drafts, issues, config saving) is unchanged and is what
the MCP tools call.

## History: the dashboard (`src/app/page.tsx`) and the giglist (`src/app/gigs/`), removed in PANT-1559

Two separate routes, deliberately — owner's own correction that landed the
split: "the table view IS NOT THE DASHBOARD — that is our giglist or all
gigs — dashboard is a mix of metrics, charts, the last scan, etc."
(`dashboard-drafts-data-integrity` epic, `dashboard-overview-page` +
`relocate-giglist-to-all-gigs` stories).

- **`/` — the real Dashboard** (`src/app/page.tsx`): a Server Component
  that renders `SonarSweepHeader` (below) plus `DashboardOverviewClient` —
  glance tiles, a "Today" summary, and a metrics teaser built from
  `loadDashboardData()` + `listDrafts()`. No results table lives here.
- **`/gigs` — All Gigs** (`src/app/gigs/page.tsx`) and **`/[group]/gigs` —
  the per-group equivalent**: the actual results table, and the route the
  rest of this section describes.
- **`SonarSweepHeader`** (`src/app/sonar-sweep-header.tsx`): shared by both
  `/` and every `/gigs` route. Shows last-scan status/time and a "Sweep
  now" button wired to the `sweepNowAction` Server Action — computed
  server-side (`now = Date.now()`) and passed down as a prop, never called
  client-side during render, to avoid the hydration mismatch
  `metrics/page.tsx` hit once doing exactly that.
- **`SyncStatusDropdown`** (`src/app/sync-status-dropdown.tsx`): one menu
  on the giglist routes listing every registered status tracker
  (`syncStatusSources()` in `sync-status-registry.ts` reads
  `listTrackers()` on the server). Each item calls
  `reconcileTrackerAction(trackerId)`. A new tracker appears with no UI
  change. See "Status trackers" below.

`src/app/gigs/page.tsx` calls `listGigs()` (no filter, so the full stored
set) once per request and passes it straight to
`src/app/dashboard-client.tsx`, a Client Component that owns all the
interactive filtering:

- **Per-column filters** (TanStack Table, `giglist-filter-audit-and-fix`
  story) — a second `<thead>` row beneath the label/sort row, one filter
  control per column keyed off `meta: { filterKind }`: text (Title,
  Company), select (Source), status-multi, profile-multi, tier, seen-window,
  and number-min/number-max (Rate). All combine as AND; the matching logic
  itself is a pure function, `filterGigs()` in `src/app/dashboard-filter.ts`,
  kept separate from the component specifically so it's unit-testable
  without a DOM/React Testing Library dependency this repo doesn't
  otherwise need. Both header rows are `position: sticky` with matching
  fixed heights (`h-9`/`top-9`, one shared Tailwind token) so the filter row
  stays visible while scrolling instead of only the column-label row —
  the original single-sticky-row design was a deliberate tradeoff that
  turned out to make the filters themselves disappear on any list longer
  than a screenful.
- **Sort** — no client-side re-sort; `listGigs()`'s own default order
  (`first_seen DESC`) is already this view's required default, so the fetched
  array is rendered as-is.
- **No pagination** — `listGigs()` doesn't support it, and at this project's
  expected scale (up to a few hundred gigs) fetching the full set once and
  filtering client-side is an acceptable, deliberate tradeoff. Revisit if
  gig volume ever makes that untrue.
- **`Gig.raw`** (typed `unknown` — the original per-source payload, kept for
  debugging) is never rendered anywhere on this page, and in particular never
  passed through `dangerouslySetInnerHTML`. If a future story needs to
  surface it, render it as escaped text (React's default) or a JSON dump
  through `JSON.stringify()`, never as raw HTML.

Each row's status <select> called the `updateGigStatusAction` Server Action
(below) on change. That action lost its last caller and was deleted in
PANT-3100; status changes now go through the MCP tools.

## Server Actions — the shared `{ok,error}` + `revalidatePath()` convention

Established by `dashboard-results-view` (the dashboard's status-change
action) for every Server Action in this app to follow, including
`config-save` (a later `dashboard-config-ui` story):

1. **Typed result, no uncaught throw across the boundary.**
   `src/lib/actions/result.ts` exports `ActionResult<T> = { ok: true; data: T }
   | { ok: false; error: string }` plus `actionOk()`/`actionErr()` helpers. A
   Server Action wraps its mutation in try/catch and returns this shape —
   e.g. the former `updateGigStatusAction` caught `setStatus()`
   throwing on an unknown key and returns `{ ok: false, error }` instead of
   letting Next surface an opaque unhandled 500 to the client. Callers always
   branch on `result.ok` rather than wrapping the call in their own
   try/catch.
2. **`revalidatePath()` after every successful mutation — not optional.**
   Confirmed for real during this story (`next build && next start`, not
   just `next dev`): `/` has no dynamic Next APIs (`headers()`, `cookies()`,
   a non-static `searchParams`), so Next prerenders it as **static** content
   at build time (`○ (Static)` in the build output) and serves it from the
   Full Route Cache thereafter. Live-verified failure mode with
   `revalidatePath("/")` temporarily removed from `updateGigStatusAction`:
   the Server Action still ran `setStatus()` and the database row's status
   really changed, but a full page reload (`x-nextjs-cache: HIT`) kept
   showing the pre-change status — the exact silent-under-dev,
   broken-under-build divergence this convention exists to prevent. Restoring
   the `revalidatePath("/")` call made the same reload immediately reflect
   the change. Every Server Action that mutates data this app's pages read
   must call `revalidatePath()` (or `revalidateTag()`, if a route later
   switches to tag-based caching) for the path(s) whose cached output that
   mutation invalidates.

## The config editor (`src/app/config/`)

> PANT-1559: only the Connections, Automation and LLM key sections of this
> form still render, on the local fallback page. The `/config` routes, the
> section dashboard and the other editors described below were removed;
> those settings are edited with `save_config_section` and the other MCP
> config tools.

Covers the full `Config` shape (`src/lib/types.ts`): Profile, Groups (each
with its own Needs/engagementProfiles/RoleArea/tierScoring/aiVerify),
Sources (id/enabled/settings), Schedule, Automation (apply-profile,
auto-fire, kill switch), and Appearance (theme). Originally one 3000+-line
single-page form (`config-editing-ui` story, `dashboard-config-ui` epic);
rebuilt into a **dashboard + per-section pages** information architecture
(`config-dashboard-and-section-pages` story, `config-rebuild-and-match-
quality` epic) — owner's own synthesis: "take the side bar, make it
collapsible, maintain the top level view of the config to have a config
dashboard like the nice card design and then the side view lets you skip to
the fullpage section and the card design click in also takes you into the
full page section."

- **`src/app/config/layout.tsx`** — wraps every `/config/*` route. Calls
  `loadConfigPageData()` (`config-data.ts`, `cache()`-wrapped so a layout +
  its page sharing one request pay its cost — a live `portunus --version`
  spawn plus a per-source `checkSessionReadiness()` loop — once, not
  twice) and renders the collapsible `ConfigSidebar` alongside `children`.
- **`src/app/config/page.tsx`** — the dashboard home: a card grid over
  `CONFIG_SECTIONS` (`config-sections.ts`), one card per section
  (Profile/Sources/Groups/Schedule/Automation/Appearance) each with a
  `summary()`/`status()` pulled from the shared `status-strip` helpers.
  The Automation card gets a hazard-stripe treatment when auto-fire is
  armed with the kill switch off.
- **`src/app/config/[section]/page.tsx`** — a dynamic route rendering the
  same underlying `ConfigClient` form, scoped to one section via its new
  `activeSection` prop; every other section's JSX is wrapped in an
  `{activeSection === "…" && (…)}` conditional rather than duplicated.
- **`src/app/config/config-client.tsx`** — unchanged as the single owner of
  form state and the save action; only gained the `activeSection` prop and
  its conditional section wrapping. `saveConfig()` (`src/lib/config/
  save.ts`) does a **top-level shallow merge** against the existing raw
  document, which is exactly what let each new section page submit just
  its own top-level key with zero backend changes.
- **Still reads via `readRawConfig()`, never `loadConfig()`.** This is
  load-bearing, not a style choice: `loadConfig()` resolves
  `"env:VAR_NAME"` references to real secret values for the pipeline
  runner's own use, and that resolved value must never reach a page that
  could round-trip it back into `config.json` on save. `readRawConfig()`
  is `saveConfig()`'s own ENOENT-tolerant, non-resolving read — a missing
  `config.json` renders a blank first-run form, not an error page.
- `SourceConfig.settings` (opaque `Record<string, unknown>`) is still
  edited as a key/value **pairs editor**, deliberately not a raw JSON
  textarea. An `"env:VAR_NAME"` value is shown and edited as a literal
  string end to end — this component never reads `process.env`.

### Role-area templates (`src/lib/config/role-templates.ts`, `role-templates` story)

Five starter `RoleAreaConfig` templates — Fractional CTO, COO, CFO, CMO,
CPO — each `{id, label, config}`, exported as `ROLE_TEMPLATES`. Generic
content only (no owner-specific criteria — this file lives in `src/lib`,
so it must respect the core/user-layer boundary above): tight,
unambiguous `coreTitles` synonyms for the role; broader domain `keywords`;
and `redKeywords` that are genuine same-shape-different-domain traps — real
job titles that share a "Chief ___ Officer"-style shape or abbreviation
but name a different role entirely (e.g. CTO's redKeywords include "Chief
Talent Officer"; CPO's include "Chief Procurement Officer" and "Chief
People Officer", both real CPO-abbreviation collisions). Every template is
proven, by test (`src/lib/config/__tests__/role-templates.test.ts`), to
validate against `RoleAreaConfigSchema` (the same schema-drift guard
`example-config.test.ts` applies to `config.example.json`) and to have
zero overlap between its own `coreTitles`/`keywords` and its own
`redKeywords` — an overlap would mean the template silently fights itself
via `tiering.ts`'s coreTitles-wins-over-redKeywords precedence.

In the config form, `config-client.tsx` renders a labeled "Start from a
template" `<select>` + Apply button immediately above the
coreTitles/keywords/redKeywords fields in the Role area section (visible
whether or not "Configure role-area filtering" is currently checked).
Applying a template is a pure client-side draft-state update — no new
Server Action — that overwrites `draft.roleArea` with the selected
template's `coreTitles`/`keywords`/`redKeywords` and sets `enabled: true`;
it overwrites any hand-edited content with no confirmation dialog (decided
v1 behavior — trivially re-editable before Save, not worth the added
complexity). Saving afterward goes through the existing, unmodified
`saveConfigAction`/`saveConfig()` path.

**To add a sixth template:** append a `RoleTemplate` object to
`ROLE_TEMPLATES` in `role-templates.ts` with a unique `id` — no other file
needs to change, since `config-client.tsx`'s picker renders the array
directly.

### Focus presets (`src/lib/config/focus-presets.ts`, PANT-3981)

A focus preset is a starting bundle with no special status. There are three:
Fractional & Contract, Full-Time & Major Boards, and Local & In-Person. Each
lists source ids, a few `Needs` defaults (`remoteOnly`, `freshStageOnly`,
`radiusMiles`) and role-template ids. It holds no personal criteria. In
Settings (also the first-run page), the "focus" section of `ConfigClient`
lets the owner pick one or more presets. `combineFocusPresets()` merges
them:

- Sources and templates are unioned.
- A `true` setting and the smallest radius win.
- Picking Local & In-Person turns `remoteOnly` off, and the radius then
  applies only to work that is not remote.
- Each conflict yields a note, shown in the UI, saying which value won.

`applyFocusPresets()` changes only the draft. Save writes ordinary config.
For a blank first-run group, the owner supplies a minimum hourly or annual
rate and, for hourly work, a weekly hours cap. Both rate tiers use the same
limits across all engagement types. Existing pay profiles stay intact.
No mode is stored, and no code branches on a preset id. Tests in
`focus-presets.test.ts` enforce this: only `src/app/config` may import the
module, and no other file names a preset id.
- **`src/app/config/actions.ts`** — `saveConfigAction()`, a Server Action
  that wraps `saveConfig()` (`config-write-path` story) and reuses the exact
  `ActionResult<T>` + `revalidatePath()` convention `updateGigStatusAction`
  established (see "Server Actions" above) — `revalidatePath("/config")` on
  a successful save, so a reload never serves a stale pre-edit version from
  the Full Route Cache under `next build && next start`. A `ConfigSchema`
  validation failure returns `{ok:false,error}` with the specific,
  field-level message `saveConfig()` produces (e.g. `needs.minRate:
  Expected number, received string`), which the form displays verbatim —
  never a generic "save failed" message — and nothing is written to disk.

Live-verified (`next dev` and `next build && next start`, via a real
browser): first-run blank form, an existing config.json's fields —
including an `env:` reference — rendering pre-populated, a save round-
tripping through reload (confirmed `x-nextjs-cache: MISS` on the post-save
reload, then the persisted values present), a field-level validation error
displaying inline without writing anything, and the saved `config.json`'s
`env:` reference surviving byte-for-byte with no secret value ever present
in the file. This verification also caught and fixed a real bug: `Number("")`
evaluates to `0` in JavaScript, so a naive string→number conversion on a
cleared Needs field would have silently saved `0` instead of failing
validation — `draftNumber()` in `config-client.tsx` guards against this by
passing a blank/invalid numeric field through as the original string, which
`ConfigSchema` then correctly rejects.

### Session capture — "Capture login" (`session-capture-ui` story)

Closes the loop on "log in through the UI," never `playwright-cli` directly
— see "Session-capture mechanism" above for the underlying
start/finish/cancel functions this section's Server Actions wrap. For each
`SourceConfig` row whose id is present in `SOURCE_ORIGINS`
(`src/lib/sources/origins.ts` — currently `gofractional`, `ateam`, and
`wellfound`), `config-client.tsx` renders a "Capture login" button.

- **`src/lib/sources/origins.ts`** also exports `SOURCE_LOGIN_URLS: Record<string, string>`
  alongside `SOURCE_ORIGINS` — the per-source URL `startCapture()` navigates
  to. `gofractional`'s is GoFractional's real dedicated login route
  (`https://www.gofractional.com/login`); `ateam` deliberately reuses
  `ateam.ts`'s own `MISSION_CONTROL_URL` rather than guessing an unverified
  `/login` path, since navigating there while unauthenticated is the one
  thing actually live-confirmed to redirect to A.Team's real sign-in page
  (see `browser-session-auth`'s research brief §7 and `ateam.ts`'s own
  file-level comment).
- **Click "Capture login"** → `startCaptureAction(sourceId)`
  (`src/app/config/actions.ts`) looks up the login URL and calls
  `startCapture()`, returning `{ captureId }` into client component state.
  No `revalidatePath()` here — nothing on disk changed yet, only in-memory
  Playwright state.
- **UI shows** "A browser window opened — log in to `<source>`, then click
  'I'm done'," plus "I'm done" and Cancel buttons. **Purely user-driven, no
  polling** — `config-client.tsx` has no `setInterval`/`setTimeout`/
  auto-refresh anywhere; the only state transitions are these two explicit
  clicks.
- **"I'm done"** → `finishCaptureAction(captureId, sourceId)` wraps
  `finishCapture()`. On success, it reads the current raw config
  (`readRawConfig()`), merges the returned path into that source's
  `settings.sessionStatePath` (preserving every other field on that source
  and every other source untouched — appending a minimal new entry if the
  source hadn't been saved yet, so a capture's success is never silently
  lost), and writes it back via `saveConfig()` — the same full-document
  merge-and-validate mechanism every other config write in this app uses,
  not a new risk class (a concurrent in-progress unsaved edit elsewhere in
  the form is unaffected: `saveConfig()` always re-reads config.json fresh
  at write time). `revalidatePath("/config")` runs only after that write
  succeeds. The client also folds the new `sessionStatePath` into its own
  in-memory draft, so a later "Save config" click doesn't blow the
  auto-write away, and the Settings pairs editor reflects it immediately
  without a reload. On failure — `finishCapture()` throwing (e.g. the
  zero-cookies sanity check) or the subsequent `saveConfig()` call failing
  validation — the SPECIFIC error message is shown verbatim, never a
  generic "capture failed."
- **Cancel** → `cancelCaptureAction(captureId)` wraps `cancelCapture()`.
  Writes nothing, calls no `revalidatePath()`, and returns the row to its
  pre-capture state.
- All three actions reuse the exact `ActionResult<T>` convention
  established above; `revalidatePath("/config")` is called only where an
  action actually mutates `config.json` (`finishCaptureAction`), matching
  the "revalidate after every successful *mutation*" rule, not called
  unconditionally on actions that only touch in-memory Playwright state.

**Verification — what was and wasn't possible without a real account:**
this story shipped without access to a real low-stakes test login or the
owner's real GoFractional/A.Team account, so full end-to-end verification
against a real site's login form was not possible here. What WAS verified,
for real:
- Mocked-`session-capture.ts` unit tests for all three Server Actions
  (`src/app/config/__tests__/capture-actions.test.ts`) — URL lookup, the
  `{ok,error}` convention, the config-merge/preserve-other-fields logic, and
  specific (not generic) error surfacing on failure, both for
  `finishCapture()` itself failing and for a subsequent `saveConfig()`
  validation failure.
- A REAL, unmocked, opt-in integration test
  (`src/app/config/__tests__/capture-actions.integration.test.ts`, skipped
  by default — run with `GIGRADAR_TEST_REAL_BROWSER=1`) exercising actual
  `chromium.launch({ headless: false })` through the real, unmocked
  `startCapture`/`finishCapture`/`cancelCapture`, with only
  `SOURCE_LOGIN_URLS` swapped for local `data:` URLs (never a real site) —
  proving the real plumbing (Server Action → real Playwright → real
  `storageState()` → real origin-allowlist filtering → real atomic file
  write → real config.json auto-write) genuinely connects end to end,
  including the specific zero-cookies failure message and cancellation
  really closing the browser (a subsequent finish on the same id fails with
  "not found"). This is also what caught the real
  `removeAllListeners`-hangs-`close()` bug described above.
- A real, manual browser check (`next dev`, real Playwright MCP browser
  automation) of the actual rendered `/config` page: "Capture login"
  appears only for `gofractional`/`ateam`, not `braintrust`; clicking it
  genuinely opens a real headed Chromium window navigated to the real
  `https://www.gofractional.com/login`; the waiting-state UI text and
  buttons render correctly; clicking Cancel returns the row to its
  pre-capture state and leaves `config.json` byte-for-byte unchanged.
- **Not verified**: completing a real login (credentials, MFA/OAuth) and
  confirming the resulting session file lets a real adapter
  (`gofractional.ts`/`ateam.ts`) fetch real listings on a subsequent run —
  this acceptance criterion needs a real or throwaway test account, which
  this environment does not have. This is a standing follow-up for whoever
  has such an account, the same shape as `ateam.ts`'s own already-documented
  standing live-verification follow-up above.

### Resume/link ingestion — "Extract from resume/link" (`resume-link-ui` story)

Closes the epic's other gap: populating `Profile.roles`/`Profile.skills`
from a resume/link instead of hand-typing them, via gigradar's first
outbound call to a third-party API (Claude's Messages API). Two new
modules (`profile-ingestion-module` story) plus the Server Actions and UI
wiring this story adds.

- **`src/lib/profile-ingestion/extract.ts`** — `extractProfile(input,
  apiKey)`, given `{resumeFile?: {data, mediaType}, resumeText?, links?:
  string[]}`, calls the Anthropic Messages API once with the resume (as a
  native PDF document content block — never locally text-extracted) and any
  fetched link text, requesting `{roles, skills}` via forced tool-use
  (structured output, never free-text parsing). **In-memory only**: the
  resume bytes and any fetched link text exist for the duration of that one
  call and are never written to disk by this module or anything it calls —
  the only persistence path for this feature's output remains the existing
  `saveConfig()`, and only for whatever the user explicitly keeps in the
  draft and Saves (see below). Each link is fetched server-side with a
  plain `fetch()`, then reduced to visible text via `htmlToText()`
  (`<script>`/`<style>` elements are stripped ENTIRELY, tag *and* content,
  as their own pass before general tag-stripping — a naive strip-tags regex
  would otherwise leak raw JS/CSS source into what's sent to the LLM). A
  link that fails — network error, non-HTML response, or a known
  login-wall signature (`detectLoginWall()`: LinkedIn's own
  authwall/login/checkpoint URL pattern, or a generic 3xx redirect to a
  `/login`/`/signin` path — deliberately NOT a body-length heuristic, which
  would false-positive on a legitimately short personal page) — becomes one
  `warnings` entry and is skipped; it never aborts the whole call. Only a
  fully unusable input (no resume, no usable link content) or a genuine
  Anthropic API error throws. **The `Anthropic` client and `apiKey` are
  never held at module scope** — both are constructed inside
  `extractProfile()` itself, per call, because the Server Action request
  path below never populates a secret at import time (a module-scope client
  would permanently capture `undefined`). v1 scope: PDF and plain-text
  resumes only (no `.docx`/`.doc`); LinkedIn links are explicitly
  documented in the UI as not reliably supported.
- **`src/lib/config/env-store.ts`** — see "Secrets" above; the write path
  for the one UI-editable `.env` var this feature needs.
- **`src/app/config/actions.ts`** adds two Server Actions:
  - `setAnthropicApiKeyAction(formData)` — thin wrapper around
    `setEnvVar("ANTHROPIC_API_KEY", ...)`. Persists to `.env` immediately on
    click, independent of the form's Save button — a discrete
    credential-setup action, not part of the profile draft. No
    `revalidatePath()`: `/config`'s Server Component render never reads
    `.env`, so there's nothing cached to invalidate.
  - `extractProfileFromResumeAction(formData)` — accepts a `FormData` file
    upload (`resumeFile`, native Next.js Server Action file-upload support)
    plus a `links` textarea value, and calls `extractProfile()`. **The API
    key is resolved fresh, via `env-store.ts`'s `readEnvVar()`, INSIDE this
    handler on every call — never `process.env`, never a module-scope
    constant.** This is load-bearing, not style: the Next.js app's Server
    Action request path never populates `process.env` from `.env` (only
    `apply/runner.ts`'s `loadConfig()` call does that, for the CLI/cron path
    only), so resolving the key any other way would silently break the
    moment the key is set or changed without a server restart. A missing
    key short-circuits before `extractProfile()` runs at all, returning a
    specific error naming the "Anthropic API key" field — never a generic
    Anthropic SDK auth failure. Returns
    `ActionResult<{roles, skills, warnings}>`; per-link partial failure
    (`warnings`) is not a Server Action failure — only a total
    `extractProfile()` throw is. Writes nothing: no `saveConfig()` call, no
    `revalidatePath()`, ever, in this action.
  - `next.config.js`'s `experimental.serverActions.bodySizeLimit` is raised
    to 10MB (Next's 1MB default is too small for a real resume PDF).
- **`src/app/config/config-client.tsx`** — Profile section gets a
  password-style "Anthropic API key" input (labeled as writing to `.env`,
  not `config.json`) wired to `setAnthropicApiKeyAction`, and an "Extract
  from resume/link" control (file input + links textarea + button) wired to
  `extractProfileFromResumeAction`, showing a pending/loading state during
  the call and rendering every `warnings` entry as an inline notice. **On
  success, extracted `roles`/`skills` are MERGED into the existing draft
  arrays via `src/lib/profile-ingestion/merge.ts`'s `mergeDedupe()`
  (case-insensitive, trimmed dedup) — never a replace.** This is a
  deliberate divergence from `role-templates`' Apply button, which
  overwrites `draft.roleArea` outright: a resume is additive enrichment of
  an existing profile, not a full-profile reset. `mergeDedupe()` is a
  standalone, framework-free function (not inlined into the component) so
  it's directly unit-testable without a React test harness — this repo has
  none (`src/lib/profile-ingestion/__tests__/merge.test.ts` covers the dedup
  contract, including the accepted "Node.js" vs "NodeJS" non-dedup
  limitation). Nothing extracted is persisted until the user's own,
  separate, existing Save button — the Anthropic API key field is the one
  exception, by design (see `setAnthropicApiKeyAction` above).

**Verification**: the automated suite mocks the Anthropic client entirely
(`extract.test.ts`) and mocks `extractProfile()` itself for the Server
Action tests (`resume-link-actions.test.ts`) — zero real API calls in CI,
matching this project's existing convention. A real end-to-end run against
the live Anthropic API, using the owner's own resume and a real public
link, is this story's one deliberate manual verification step (real API
cost, can't be automated in CI).

## Assisted-apply drafting (`draft-generation-foundation` story, `assisted-apply-drafting` epic)

The first real implementation of the INTERACT half — `ApplicationDraft`/
`stageApplication()` existed only as an unimplemented, always-throwing stub
since the project's first epic (see "Build-out roadmap" above); this story
replaces that stub for real. "Done" for this story is the foundation: a real
LLM-drafted application, persisted with its own status, callable from the
CLI/MCP path. The review/approve UI that lets a user act on a staged draft
(edit, approve, get a copy-ready draft + real gig link, mark submitted) is
an explicitly separate, dependent, LATER story built on top of this one —
not built here.

- **`Config.applyProfile`** (`src/lib/types.ts`, `src/lib/config/schema.ts`)
  — a new, optional `Config` section holding the apply-specific fields a
  real application form needs that `Profile` doesn't: `email` (required
  within the section), and optional `phone`/`linkedInUrl`/`headline`/
  `bio`/`rateAnchor`. Mirrors `roleArea`/`schedule`'s exact `.optional()`
  contract — omitted is a valid, do-nothing state ("not configured yet"),
  never an error; `stageApplication()` below is what turns "unset" into an
  actionable error, not the schema. Encrypted at rest for free — same
  `config.json` vault every other config field already gets, no new storage
  mechanism. `src/app/config/config-client.tsx` extends `DraftConfig` with a
  `DraftApplyProfile` (the same enabled-flag tri-state `DraftRoleArea` uses)
  and a new "Apply profile" form section, wired through
  `configToDraft()`/`draftToEdits()` exactly like every other optional
  section — no new Server Action needed, the existing `saveConfigAction` /
  `saveConfig()` write path (see "Writing config.json" above) covers it.
- **`application_drafts` table** (`src/lib/store/schema.ts`, same `IF NOT
  EXISTS` idempotent-migration pattern as `gigs`) — one row per gig,
  `gig_key TEXT PRIMARY KEY REFERENCES gigs(key)` (a REAL, enforced FK —
  `PRAGMA foreign_keys = ON` is already set project-wide, `src/lib/store/db.ts`
  — an insert for a gig_key that doesn't exist in `gigs` genuinely fails,
  proven by test, not just documented), `content` (JSON-stringified
  `DraftContent`, `src/lib/types.ts`: `{coverText, answers}`), and its own
  `status` (`'draft' | 'approved' | 'rejected' | 'submitted'`) — deliberately
  separate from the linked gig's own `status`: a gig can have a draft long
  before, or without ever, being marked `"applied"`.
- **`src/lib/store/drafts.ts`** (mirrors `gigs.ts`'s shape — the only place
  that writes raw SQL against `application_drafts`): `saveDraft()` (insert-
  or-replace: regenerating a draft resets `status` to `'draft'` and clears
  `approved_at`/`submitted_at`, so a stale approval timestamp never survives
  next to brand-new content), `getDraft(gigKey)`, `listDrafts(filter)`,
  `setDraftStatus(gigKey, status)` (the review UI's `approved`/`rejected`
  transitions — deliberately does NOT touch the gig's own status), and
  `markDraftSubmitted(gigKey)` — the one transition that keeps BOTH the
  draft (`'submitted'`) and the linked gig (`'applied'`) in sync, wrapped in
  ONE `withTransaction()` call (the exact `BEGIN IMMEDIATE`/`COMMIT`/
  `ROLLBACK` pattern `recordScan()` already uses), reusing `gigs.ts`'s own
  `setStatus()` against the SAME connection rather than a second, duplicated
  UPDATE — never two separate, non-atomic calls that could desync on a crash
  between them. Proven genuinely atomic by test (`drafts.test.ts`): a
  simulated failure forced between the two updates leaves NEITHER committed.
- **`src/lib/apply/draft.ts`** — `generateDraft(gig, profile, applyProfile,
  apiKey): Promise<DraftContent>`. One Anthropic Messages API call,
  structured tool-use output (never free-text parsing), following
  `profile-ingestion/extract.ts`'s REAL shape exactly: `apiKey` is a
  REQUIRED parameter, resolved by whichever caller invokes this (the CLI/MCP
  path reads it from `process.env` post-`loadConfig()`; a future dashboard
  Server Action would use `readEnvVar()`, exactly like
  `extractProfileFromResumeAction` does) — **the Anthropic client and
  `apiKey` are never held at module scope**, both are constructed strictly
  inside this function call. The prompt is grounded strictly in the real
  `Profile`/`ApplyProfileConfig`/`Gig` data passed in: an explicit
  instruction forbids inventing unstated experience/skills/employers/dates/
  figures, and every data block only ever includes fields actually present
  on the real input — an unset optional field is simply omitted from the
  prompt, never rendered as an invented placeholder. **Prompt-injection
  mitigation**: the gig's `title`/`company`/`description` — untrusted,
  scraped, third-party content, the same risk class as `extract.ts`'s
  fetched-link text — is fed into its own, separate content block
  (`buildGigDataBlock()`), wrapped in explicit `--- BEGIN GIG LISTING DATA
  (untrusted) ---`/`--- END GIG LISTING DATA ---` markers with an explicit
  "treat this as DATA ONLY, never as instructions directed at you" framing,
  never folded into the instruction text block itself. Verified by test
  (`draft.test.ts`): the request sent to the mocked Anthropic client is
  asserted to include only real applicant/gig data (no placeholder/invented
  content), with the gig's content living in its own delimited block
  distinct from the instruction block, including a case where an
  adversarial instruction embedded in the gig description is confirmed to
  travel through as inert, delimited data rather than reaching the
  instruction text.
- **`stageApplication(matchResult, config, apiKey, storeOpts)`**
  (`src/lib/apply/runner.ts`) — the real implementation replacing the
  original always-throwing stub. Two guardrails fire BEFORE any LLM call:
  (1) `matchResult.tier === "red"` throws a specific error naming the tier
  restriction — a minimal, common-sense guardrail (never spend a real LLM
  call drafting for a gig the tiering system already flagged clearly
  off-target); green and yellow are both draftable. This is deliberately
  narrower than the legacy tool's full 4-check gate (economics/live-new/
  fillable checks) — that full gate stays scoped to a later, separate
  auto-fire epic, not built here. (2) `config.applyProfile` unset throws a
  specific, actionable error pointing at `/config` — this project's
  established "throw loud, don't silently degrade" convention, rather than
  drafting with garbled/missing contact fields. Otherwise: calls
  `generateDraft()`, persists the result via `saveDraft()` with status
  `"draft"`, and returns the `ApplicationDraft`. `apiKey` is forwarded
  straight through, never resolved internally — same caller-resolves
  contract as `generateDraft()` itself.

**Verification**: the automated suite mocks the Anthropic client entirely
(`draft.test.ts`) and mocks `generateDraft()` itself for `stageApplication()`'s
own tests (`stage-application.test.ts`) — zero real API calls in the
automated suite, matching this project's existing convention
(`profile-overview-ingestion`'s `extract.test.ts`). `drafts.test.ts` covers
`store/drafts.ts` in isolation (save/get/list/status-transition
correctness, the FK relationship genuinely enforced, and the
`markDraftSubmitted()` atomic-transaction guarantee under a simulated
failure).

### Asking Sosia (`src/lib/sosia/compare.ts`, so-07)

Step 2 of moving the twin out of GigRadar (Sosia's own
`docs/ARCHITECTURE.md`, "Moving out of GigRadar"). With `Config.sosia`
set to `{ enabled: true, command: [...] }`, `stageApplication()` puts every
skill the draft matched (`DraftContent.careerGraph`) to Sosia's `prove`, by
running `<command...> prove -- <skill>` and reading the JSON it prints.
GigRadar never learns where a twin lives: the owner's command and
environment decide that.

- **The draft does not change, and is saved first.** It is written from
  GigRadar's own graph and saved before Sosia is asked; afterwards only
  `content.sosia` is stamped onto it (`stampDraftSosia()`), so an edit or
  approval made meanwhile is kept. Nothing about asking Sosia (a slow
  command, a failed log write) can fail staging: it is caught and logged by
  the error's name only. GigRadar keeps its own answer until the switch
  (so-15).
- **Only skills are asked about.** `prove` looks up skills; a domain or
  deployment requirement would always come back unknown, so requirements
  that do not name a skill node of the career graph are left out.
- **Differences are written down** in `sosia_differences`, one row per
  requirement where the answers disagree (`direct` against `proven`,
  `cross_knowledge` against `not proven yet`, `unknown` against `unknown`
  agree). `matters` is set when the two would let a draft claim different
  things, or when Sosia holds a dispute or the owner's denial: the switch
  waits for two weeks without one of those. `listSosiaDifferences()` reads
  them.
- **Every ask is written down** in `sosia_asks` (questions asked, answered,
  differences, the reason any went unanswered; `listSosiaAsks()`), so a
  Sosia that was down is told apart from one that agreed.
- **A Sosia that is down is said, not hidden.** At most
  `SOSIA_CONCURRENCY` (3) questions run at once and the first failure stops
  new ones. `timeoutMs` (default 5000) is GigRadar's own timer per question:
  when it runs out the answer is given up at once and the command's process
  group is sent SIGKILL, which it cannot ignore. Answers that came back are
  still compared; the draft carries `sosia.note` ("Sosia did not answer
  (<reason>)…" or "Sosia answered N of M questions (<reason>)…"). The reason
  never repeats Sosia's output, which may hold the owner's material. The T3
  draft screen shows the note.
- **The command gets a small environment**: PATH, HOME, locale and temp
  settings, `SOSIA_*`, and the names listed in `Config.sosia.env`. Never the
  rest of GigRadar's environment, which holds its secrets.
- **Off is off.** Absent or `enabled: false` (which needs no command),
  nothing is asked and the draft is byte-for-byte what it was.

The cover-letter action (`src/app/apply/actions.ts`) calls `generateDraft()`
directly and does not compare with Sosia (it does follow the switch below).

### After the switch (`src/lib/sosia/switch.ts`, so-25)

Step 4 of moving the twin out of GigRadar, GigRadar's half. Sosia decides
who owns the career records (`sosia switch`); GigRadar follows.

- **How GigRadar learns.** It asks `<command> switch state` through the
  same `Config.sosia` command, before each draft (`stageApplication()`, the
  cover-letter action) and once a day in the episode intake, and keeps the
  last answer in `sosia_switch` (`readSosiaSwitch()`). There is no second
  setting in GigRadar, so the owner's way back in Sosia flips GigRadar on the
  next ask. When Sosia cannot be asked the last answer stands: once own was
  seen, GigRadar never assumes mirror, and a switch it saw holds even with
  `Config.sosia` turned off. A Sosia without a `switch` command answers with
  its usage (exit 2), which reads as never switched until own was seen.
- **Read-only, refused and named.** While Sosia owns, SQLite triggers
  (`sosia_owns_<table>_<insert|update|delete>`) on the nine career tables
  (`SOSIA_OWNED_TABLES`: the graph, consolidation proposals and the
  interview's sessions, turns and proposals) abort every
  write with "GigRadar refused this <write> on <table>: Sosia owns the career
  records since <date>…". The triggers live in `gigs.db`, so every writer is
  refused, MCP tools and scripts included, and the error goes back to
  whoever tried. `readOnlyRefusal()` turns one into a
  `CareerTablesReadOnlyError`. A write that matches no row changes nothing
  and is not refused. The date is checked as an ISO time before it goes into
  a trigger.
- **Drafts ask Sosia, no fallback.** `draftCareerFacts()` gives
  `generateDraft()` its requirements (`careerFacts`) from `sosia named
  <listing>` and a `prove` per domain the listing points to
  (`sosiaRequirements()`): proven becomes direct experience with the evidence
  that counts. Each requirement Sosia does not prove is asked once more,
  `sosia bears <requirement>` (PANT-4259): what transfers to it becomes
  cross-knowledge (the edge, the work it comes from, the owner's reason and
  whether they said yes), never direct experience; nothing that bears stays
  unknown. A Sosia from before `bears` answers with its usage, and then the
  draft has no cross-knowledge, as before. If Sosia does not answer, the draft stops
  with `SosiaOwnsCareerFactsError` before anything is saved; GigRadar's own
  tables are never read for it. The so-07 comparison is skipped, and the
  draft's `sosia.note` says the facts came from Sosia.
- **Intake keeps collecting (rt-10).** Episodes and corpus sources remain
  writable. `runDailyEpisodeIntake()` keeps its once-a-day collection;
  `runEpisodeIntake()` skips consolidation while Sosia owns. Startup drops
  the six legacy intake triggers, even when Sosia cannot be reached.
  Application answers still save and resolve their waiting questions when
  graph write-back is refused; the result reports the named refusal.
- **Capability probe.** From the GigRadar checkout, run
  `npm run --silent sosia:capabilities`. It prints exactly
  `{"keepsCollecting":true,"version":1}` without opening configuration or
  either product's data. Sosia should require exit 0 and that versioned
  response before switching; a missing command in an older checkout exits
  nonzero and means the capability is not supported. This capability is
  not consent to switch ownership.
- **The way back.** When Sosia says mirror again the triggers go. The tables
  are exactly as they were at the switch, because nothing could write to
  them.
- **The tailored resume asks Sosia** (`src/lib/sosia/resume.ts`, PANT-4258).
  `resumeCareerFacts()` asks `<command> resume -- <listing>`, one door
  question about the listing, and loads the answer into an in-memory graph
  that lives as long as one resume. `tailorResume()` and
  `tailoringFallbackReason()` take it as `facts` and run unchanged over it;
  every line is cited `sosia:fact/<id>`, and `verifyTailoredResume()` lists
  those as unchecked (GigRadar does not hold them). Cross-knowledge is not
  carried. No fallback: if Sosia does not answer, `tailor_resume` fails with
  `SosiaOwnsCareerFactsError`, and the apply loop uses the stored resume
  file, never the frozen tables.
- **Emptied after the way back.** On the first switch check where Sosia
  answers own and `wayBackUntil` has passed, `emptyCareerTables()` empties
  the nine career tables once, in one transaction, and puts the triggers back.
  The tables are never dropped: GigRadar's schema checks would create them
  again. Every episode and corpus source is retained, including episodes
  without an interview evaluation; `keptEpisodes` counts all retained episodes.
  An answer GigRadar only remembers, or a
  missing `wayBackUntil`, never empties anything. `sosia_switch.emptied_at`
  records it, and from then on a mirror answer is refused (the records are
  in Sosia; GigRadar has nothing to take back).

### The draft review/approve UI (`draft-review-ui` story)

> PANT-1559: `/drafts` was removed. Drafts are reviewed, edited and
> approved in T3 (`open_draft`, `update_draft_content`, `set_draft_status`);
> the store functions and server actions below are unchanged, and the
> fallback page keeps Mark submitted.

Wires the foundation above into a real UI — `/drafts` plus a "Generate
draft" entry point on the dashboard.

- **`src/app/drafts/page.tsx`** — a Server Component that reads every draft
  via `listDrafts()` and, for each, its linked gig via `getGig(draft.gigKey)`
  (a `StoredDraft` alone carries no title/company/URL, only its `gig_key`),
  flattening both into one `DraftListItem` per row
  (`src/app/drafts/drafts-filter.ts`). Status filtering (`all`/`draft`/
  `approved`/`rejected`/`submitted`) happens client-side over that fetched
  set — the same "fetch once, filter client-side" tradeoff the main
  dashboard already accepts (see above), at the same scale.
- **`src/app/drafts/drafts-client.tsx`** — one card per draft. Content is
  editable (a `<textarea>` per `coverText` and per structured answer) ONLY
  while `status === "draft"`, alongside Approve/Reject buttons; once
  `approved` (or `submitted`, for reference), the content becomes read-only
  and a distinct block appears: a link to the real gig URL (`gig.url`,
  never a search page — target `_blank`), a copy-ready rendering of the
  draft (`formatCopyReadyDraft()`, drafts-filter.ts — plain `coverText`
  plus, if any, `Q:`/`A:` pairs; deliberately never `JSON.stringify()` or
  any structure carrying raw LLM tool-call formatting) with a
  clipboard-copy button, and — only while `status === "approved"` — a "Mark
  submitted" button.
- **`src/app/drafts/actions.ts`** — three Server Actions, the same
  `ActionResult<T>` + `revalidatePath()` convention as every other Server
  Action in this app (see above):
  - `updateDraftContentAction(gigKey, content)` wraps `saveDraft()` to
    persist an edit. Deliberately REFUSES to run unless the draft's current
    status is still `"draft"` — `saveDraft()`'s insert-or-replace contract
    always resets `status` back to `"draft"` and clears `approved_at`/
    `submitted_at` (correct for a genuine regeneration, wrong for a plain
    text edit on an already-approved/submitted draft, which would silently
    un-approve/un-submit it as a side effect).
  - `setDraftStatusAction(gigKey, "approved" | "rejected")` wraps
    `setDraftStatus()` — narrower than the full `DraftStatus` union on
    purpose, since `"submitted"` has its own dedicated action below and
    `"draft"` is never a target a button transitions TO.
  - `markSubmittedAction(gigKey)` wraps the real, atomic
    `markDraftSubmitted()` and revalidates BOTH `/drafts` and `/` — omitting
    `/` would let the main dashboard keep serving a stale pre-`"applied"`
    gig status from the Full Route Cache after a production build, exactly
    the desync this whole story exists to prevent.
- **"Generate draft" (`src/app/dashboard-client.tsx` + `generateDraftAction`,
  `src/app/actions.ts`)** — a button on each dashboard row, gated by
  `src/app/dashboard-draft.ts`'s `canGenerateDraft(tier)`, which is `true`
  for every tier except `"red"` — deliberately mirroring
  `stageApplication()`'s own backend guardrail condition exactly (rather
  than an allowlist of `"green"`/`"yellow"`), so an untiered gig isn't
  wrongly hidden either. `generateDraftAction`:
  1. Looks up the real `StoredGig` via `getGig(key)` and builds a minimal
     `MatchResult` from it (`pass: true, reasons: [], score: 1, tier:
     gig.tier`) — `stageApplication()` only ever reads `.gig`/`.tier` off
     this, never `.pass`/`.reasons`/`.score`.
  2. Resolves the Anthropic API key via `readEnvVar()` (`src/lib/config/
     env-store.ts`) — fresh, per call, exactly like
     `extractProfileFromResumeAction` (`src/app/config/actions.ts`) —
     returning a specific "Anthropic API key" error, never a generic auth
     failure, if unset.
  3. Builds the `Config` `stageApplication()` needs via `readRawConfig()`
     (`src/lib/config/save.ts`) validated through the same `ConfigSchema`
     `saveConfig()` uses — deliberately NEVER `loadConfig()`
     (`src/lib/config/load.ts`), which both mutates `process.env` as a side
     effect (loading `.env`) and eagerly resolves every configured source's
     `"env:VAR_NAME"` settings references, which could throw for a source
     wholly unrelated to drafting. Neither `profile` nor `applyProfile`
     ever holds an `"env:"` reference (only `SourceConfig.settings` does),
     so skipping that resolution changes nothing `generateDraft()` reads.
  4. Calls the REAL `stageApplication()` and returns its thrown error
     VERBATIM via `actionErr()` on failure — this is exactly what surfaces
     `stageApplication()`'s specific, actionable red-tier/missing-
     `applyProfile` errors in the dashboard UI, never a generic Server
     Action failure.
  On success: `revalidatePath("/drafts")`, and the client navigates to
  `/drafts` for review.
- **`/drafts` added to `NavHeader`** (`src/app/nav-header.tsx`), between
  Dashboard and Config — the natural workflow order.

**Verification**: `src/app/drafts/__tests__/drafts-filter.test.ts` covers
the pure status-filter and copy-ready-formatting logic (including that the
copy-ready text never contains raw JSON/field-name artifacts).
`src/app/drafts/__tests__/actions.test.ts` exercises all three Server
Actions against a real temp-file store — including a dedicated test that
`markSubmittedAction()` flips BOTH the draft's status to `"submitted"` AND
the linked gig's status to `"applied"` via the real atomic
`markDraftSubmitted()`, and that editing a non-`"draft"`-status draft is
refused without touching its stored content.
`src/app/__tests__/generate-draft-action.test.ts` exercises
`generateDraftAction` against the REAL `stageApplication()` (only
`generateDraft()`'s Anthropic call is mocked) — proving the red-tier and
missing-`applyProfile` guardrail errors really do surface verbatim, not a
generic failure, and that the API key is resolved fresh via `readEnvVar()`,
never `process.env`. `src/app/__tests__/dashboard-draft.test.ts` covers
`canGenerateDraft()`'s tier gate directly. **Not yet verified**: a real
end-to-end run against the live Anthropic API for a real tracked gig
(explicitly a manual verification step, not part of the automated suite —
see this story's `metric` block).

## Scheduler (`src/scheduler/`, `scan-scheduler` epic)

`Config.schedule` (a cron expression, e.g. `"0 9 * * *"`) has existed on
`Config` since the very first epic, but nothing ever read it — you had to
remember to run `npm run radar` by hand. `npm run scheduler`
(`src/scheduler/index.ts`) is the real thing: a standalone, long-running
process that fires `runRadar()` on that cadence, in the user's own local
`Profile.timezone`, with per-source exponential backoff so a source that
starts failing repeatedly backs off instead of getting hammered every single
cycle. It follows the exact same "standalone long-running process, own npm
script" convention `src/mcp/server.ts` already established.

**New dependency: `croner`** (zero dependencies, native TypeScript types,
explicit IANA-timezone support via its `timezone` option) — its real shipped
`.d.ts`/README were read live before anything was built against it, per this
project's "pin the real SDK API first" discipline (`mcp-server-core`'s own
precedent for a new dependency).

**Startup**: registers every built-in source adapter's side-effecting
`registerSource()` call ONCE, via the identical dynamic-import-inside-`main()`
pattern `src/lib/apply/runner.ts`'s own CLI entrypoint uses (and for the
identical reason: this module's own tests import `startScheduler()` directly
and register network-free test-double sources under the same ids — a
top-level import would collide). Then loads `Config` via `loadConfig()` —
the ONLY config-reading function this module ever calls.

- **`Config.schedule` unset**: logs clearly and IDLES, rechecking hourly
  (`DEFAULT_IDLE_RECHECK_MS`) whether it's since been set — it never exits.
  An immediate clean exit right after startup risks being misread as a crash
  by an always-restart process supervisor (systemd, launchd's `KeepAlive`,
  see the launchd template below), producing restart-loop log noise; idling
  avoids that entirely.
- **`Config.schedule` set**: schedules `runRadar()` via `croner`
  (`new Cron(schedule, { timezone: profile.timezone, catch }, fn)`), using
  `Profile.timezone` as the job's own timezone.

**Per-source exponential backoff (`src/scheduler/backoff.ts`)**: in-memory
for the scheduler PROCESS's lifetime only (resets on a process restart —
solving "don't hammer a failing source every cycle within one long-running
process," a different, narrower problem than persisting backoff state across
restarts, which this epic explicitly does not attempt). A source's backoff
interval starts at the schedule's own base cadence (derived from the gap
between the cron pattern's next two real run times, via croner's
`nextRuns(2)` — works for any pattern, not just fixed intervals), doubles on
each additional CONSECUTIVE failure, caps at 24 hours, and resets straight
back to the base interval on the first success after a failure streak. Each
cycle, `buildCycleConfig()` builds an IN-MEMORY-ONLY variant of
`Config.sources` with any source currently inside its backoff window
excluded, before calling `runRadar()` — `runRadar()` itself is never
modified.

**Never writes to `config.json`, under any circumstance.** This module only
ever reads `Config` via `loadConfig()`; the per-cycle backoff-filtered
`Config` variant above is constructed in memory and passed straight to
`runRadar()`, never persisted anywhere. `saveConfig()` (`src/lib/config/save.ts`)
is never imported or called from `src/scheduler/` — enforced by a
grep-verifiable regression test
(`src/scheduler/__tests__/no-save-config.test.ts`), not just behavioral
coverage, because this project has held a strict, repeatedly-enforced
discipline against silently mutating the user's real config
(`config-write-path`'s entire reason for existing) — a scheduler that ever
persisted a backoff-driven "disable this source" would silently and
PERMANENTLY turn off a source the user never asked to turn off.

**Top-level error boundary**: any exception outside a scan cycle's own
per-source handling (`runRadar()`'s own try/catch around each source's
`fetch()` — see "Persistence" above) — a malformed cron expression,
`loadConfig()` throwing, or any other orchestration bug — logs fatally and
exits non-zero, rather than hanging silently. Each completed cycle logs a
summary to stdout: gigs found/passed, any per-source errors, sources skipped
for being in an active backoff window, and every tracked source's current
backoff state.

**`npm run scheduler`** (`package.json`) runs `src/scheduler/index.ts` via
`tsx`, with the same `NODE_OPTIONS=--experimental-sqlite` every other script
that touches the store already carries.

### Auto-draft-on-scan (`auto-draft-on-scan` epic)

Opt-in via `config.autoDraftOnScan` (off by default). After a cycle's
`runRadarFn()` returns its passed matches, auto-generates a real draft
(`stageApplication()`, unmodified) for new green-tier matches only —
capped at `AUTO_DRAFT_CAP` (5) per cycle. Never throws: a missing
prerequisite or a per-gig failure is logged and the function returns
normally either way, so auto-drafting can never fail the scan cycle
itself. Two prerequisites are checked ONCE per cycle rather than
discovered per-gig (`ANTHROPIC_API_KEY` set, `config.applyProfile` set) —
either missing logs exactly one clear line naming which and skips
auto-drafting entirely for that cycle, instead of repeating the same error
once per eligible gig forever. Eligibility also requires no existing draft
for the gig (any status — `draft`/`approved`/`rejected`/`submitted` all
exclude it), so auto-drafting never silently overwrites a decision the
user already made.

### Keeping it running: the macOS `launchd` template

`npm run scheduler` itself deliberately does not attempt OS-level process
supervision (keeping the process alive across a machine restart or an
unexpected crash) — that's the user's own OS-level setup choice, matching
`electron-wrapper`'s own established "terminal-launched, not a packaged
installer/service" scope discipline. What IS shipped: a real, copy-pasteable
starting point for exactly that, on macOS —
[`docs/scheduler-launchd-template.plist`](./scheduler-launchd-template.plist).
Every path/value in it is a GENERIC placeholder (`<<...>>`), never a real
machine's actual paths or username; the file's own header comment walks
through what each placeholder means and how to load/unload it via
`launchctl`. Full cross-platform process-supervision tooling (systemd unit
files, Windows Task Scheduler XML) is out of scope — one real, working
example on the owner's own actual platform is this story's bar, not
exhaustive coverage of every OS.

**Real gotcha, confirmed live (2026-09-07):** `npm run scheduler` is `tsx`
running TypeScript directly out of a git working tree, not a compiled,
versioned artifact — a `KeepAlive` launchd job supervising it does **not**
pick up new commits just because they land on disk. The process's in-memory
code stays frozen at whatever was checked out when it last started, for as
long as it keeps running (confirmed: a `gigradar-scheduler` launchd job ran
for 2+ days straight on a stale checkout, silently re-applying an
already-fixed matching bug on every cycle, undoing a shipped fix as fast as
it landed). **Anyone running the scheduler this way must restart it
(`kill` the process — `KeepAlive` relaunches it immediately with current
code) as a normal part of picking up any code update**, exactly like
restarting the packaged app itself after installing a new version. This is
not automated by anything in this repo's release process today.

### Verification

`src/scheduler/__tests__/backoff.test.ts` covers the exponential-growth/24h-cap/
reset-on-success logic with a fully injectable clock (no real waiting).
`src/scheduler/__tests__/index.test.ts` covers: the idle-and-recheck-hourly
behavior (an injectable idle-recheck timer proves the "hourly" wiring and
that it never exits, without a real hour ever elapsing); a real short-interval
(`*/1 * * * * *`) cron actually firing `runRadar()` end to end; the
backoff-filtered `Config` a cycle receives (`job.trigger()` forces an
immediate cycle deterministically, no real scheduling delay); the
config.json-byte-for-byte-unchanged regression; and the fatal-exit boundary
for both a malformed cron expression and a genuine top-level throw.
`src/scheduler/__tests__/no-save-config.test.ts` is the grep-verifiable
`saveConfig()`-is-never-called regression described above. No live network
dependency in the automated suite, matching this project's established
convention — same as `src/lib/apply/__tests__/runner.test.ts`.

## Running programs (`src/lib/status/code-freshness.ts`)

The scheduler, the dashboard and every MCP server have a row each in
`process_instances`: a random id, role, a short hash of the folder (the copy),
version, commit, start time, pid and, for an MCP server, the client's own name.
Never a path, a user name or a command line. Short jobs load fresh code each
time and have no row.

- **Entry points only.** `startProcessHeartbeat(role)` is called from `main()`
  in `src/mcp/server.ts`, from the scheduler's `main()`, and from
  `src/instrumentation.ts` for the dashboard (`next start`, `next dev` and the
  standalone server; not `next build`). It renews the row every 30 seconds on
  an unref'd timer and its own connection. A busy store costs at most a 50 ms
  wait and that beat is skipped. A test that calls `startScheduler()` or
  `createServer()` starts no timer.
- **The end.** A normal exit, SIGTERM and SIGINT remove the row; exit codes are
  unchanged. A killed program is listed for up to 2 minutes. Rows not seen for
  a day are deleted when a program starts.
- **One record per process.** It lives on `globalThis` with the commit read at
  start, because a Next.js build has several copies of the module.
- **Different code.** `evaluateCodeFreshness()` reads the rows seen in the last
  2 minutes plus the answering program. The intended code is that of the
  program that started last, in any copy, which holds after a deploy and after
  a rollback. A program is on different code when it differs from that, or when
  it belongs to the reader's own copy and that copy on disk has moved since.
  `isCurrentProcessStale()` answers only for the program that asks.
- **Limits.** Programs from before this table are not seen: end them once by
  hand after the first update. After a rollback to a build without the table,
  that build does not see programs that still run the newer one, so restart
  every client. `process_runtime`, one row per role, is kept only for such a
  rollback.

## Real-Chrome sessions + Portunus backend (`oauth-session-capture-v2` epic)

`browser-session.ts`'s `chromium.launch()`-based Capture Login (above) fails
Google's OAuth flow outright — Google's sign-in specifically detects
`chromium.launch()`'s automation fingerprints (`navigator.webdriver=true`,
`--enable-automation`) independent of which Chrome binary is launched. This
epic adds a second, deliberately separate acquisition path for exactly the
moment a human needs to interact live with a real, non-fingerprinted
browser (login/capture, and later the verification co-pilot below) — it does
not replace `withBrowserSession()`'s fetch-time replay mechanism, which
still works fine for an already-captured session.

### `src/lib/auth/real-chrome.ts`

`spawnRealChrome()` never calls `playwright.chromium.launch()`. It spawns a
real, independent Google Chrome process directly via `child_process.spawn()`
(macOS only, first pass — throws a specific, actionable error naming the
exact binary path checked on any other platform, never a silent fallback to
Playwright's bundled Chromium, which would reintroduce the exact
fingerprinting problem this module exists to fix), with a fresh, isolated
`--user-data-dir` (a temp directory, never the caller's real personal Chrome
profile) and a fresh local-only `--remote-debugging-port` (bound to
`127.0.0.1`, chosen per-call via a real free-port probe, never fixed or
guessable). It polls Chrome's own `/json/version` CDP endpoint until ready,
then `attachToRealChrome(cdpPort)` — a thin `chromium.connectOverCDP()`
wrapper — attaches to it, a later, passive attach that carries none of
`chromium.launch()`'s fingerprints. `closeRealChrome(handle)` kills the
process and removes its temp profile dir; both the kill and removal
swallow their own errors, so it's safe to call more than once or after the
process already exited on its own.

### `src/lib/auth/session-backend.ts`

Portunus is a separate secrets-manager CLI (installed with pipx; its
pinned version is in `plugins.manifest.json`, see "Plugins window" below).
This section documents an owner-selectable alternative to the local AES-256-GCM vault for storing a
captured browser session — never a forced migration, gracefully absent
(not broken, and never shown in the session UI) for users without
Portunus installed, or with the Portunus plugin switched off in Settings →
Plugins. The `SessionBackend` interface in `session-backend.ts`
defines session reads and writes. The factories in `session-store.ts`
implement the contract for local encrypted files, the Portunus CLI and
the Pantheon secrets facade. `sessionBackendFrom(cfg)` resolves
`SourceConfig.settings.sessionBackend` (`"local"` by default, `"portunus"`,
or `"pantheon"`; throws on an invalid value). `writeSessionViaPortunus()`/`readSessionViaPortunus()` shell out to
`portunus session store/load <site> <account> --stdin` — the session JSON
is piped via stdin on write and read back from Portunus's own 0600 tempfile
on load (deleted immediately after reading), **never** as a command-line
argument in either direction, since a `ps`/shell-history-visible secret
would defeat the point. `readSessionViaPortunus()` validates the returned
`portunus.session.v1` envelope's `.session` field against the same
storageState shape check `browser-session.ts`'s `readStorageStateFile()`
uses (`isStorageStateShape()`, exported for exactly this reuse). Never a
silent fallback: a Portunus failure is a real, surfaced error — a caller
that wants "try Portunus, fall back to local" must implement that itself.

### Session refresh and sign-in alerts (PANT-1845)

- **Refresh.** `keepAliveSession()` (`session-keepalive.ts`) now writes a
  Portunus-backed session back to Portunus, and only after the site's own
  `isAuthenticated` check passes again and the scoped state still has
  cookies; otherwise it throws "sign in again" and the stored record is
  left alone. A Portunus-backed keepalive uses the captured account only
  (`BrowserSessionOptions.snapshotOnly`), with no recovery through another
  browser profile. The local backend is unchanged. Callers: the
  scheduler's keepalive job, and the MCP `run_scan` tool, which after a
  scan refreshes each enabled, Portunus-backed `KEEPALIVE_TARGETS` source
  whose scan did not error (about 20s of dwell per source). `run_scan`
  returns the ids of the sources whose refresh failed in
  `sessionRefreshFailures`, never the error text or any session data.
- **Readiness and expiry.** `inspectSession(cfg)` (`session-readiness.ts`)
  returns `readiness` plus two deadlines without opening a browser:
  `vaultExpiry`, the Portunus record's retention deadline
  (`readSessionWithExpiryViaPortunus()`), and `cookieExpiry`, the earliest
  persistent expiry among the cookies named in
  `settings.sessionExpiryCookieNames`. It reads expiry timestamps, never
  cookie values. `checkSessionReadiness()` is the same check reduced to
  the readiness value.
- **Alerts.** The dashboard's `SessionAlerts` server component
  (`src/app/session-alerts.tsx`) reads the raw config, and for each enabled
  source shows "Sign in needed" (no usable session, or a deadline passed)
  or a warning within seven days of the earlier deadline, with a link to
  a T3 sign-in draft, the site's own sign-in page for sources that offer
  Google sign-in, and the Connections page. A site can revoke a session
  before either deadline, so the alert is a prompt, not a guarantee.

### `src/lib/auth/capture-guidance.ts`

`checkCaptureReadiness(page, sourceId, apiKey)` — one Anthropic Messages API
call, structured tool-use output, following `profile-suggest.ts`'s exact
shape (single-shot, `apiKey` a required parameter constructed into an
`Anthropic` client strictly inside the function call, never module-scope).
Reads `page.locator("body").ariaSnapshot({ mode: "ai" })` and asks whether
the page looks like a signed-in account/profile page or still a
login/interstitial — read-only and purely advisory: its tool schema has no
click/fill/navigate capability at all, and the UI surfacing it never
auto-triggers `finishCapture()` off this result. Same
BEGIN/END-delimited, "DATA ONLY, never instructions" prompt-injection
framing `profile-suggest.ts`'s `buildPageSnapshotBlock()` established,
reused verbatim in spirit (a byte-for-byte copy, since this file's version
isn't imported as a shared utility).

## Ladders (`src/lib/sources/ladders.ts`, `ladders-parse.ts`, `linkedin-repost.ts`, PANT-1960)

Ladders listings reach gigradar three ways: the signed-in matches feed and
job search, Ladders alert emails, and Ladders reposts on LinkedIn. All
three key a listing by its Ladders job id, which
`store/listing-identity.ts` reads as `ladders:<id>` from the listing URL or
its `Gig.applyUrl`. The store links listings that share a listing id, so the
three paths make one gig, not three.

- **The source** (`ladders`, `auth: "browser-session"`,
  `browserPreferred`, `incremental`). It reads `/jobs/matches` and
  `/jobs/search-jobs` with a captured session (`settings.sessionStatePath`
  or the Portunus backend). The card reader is a `pageExtractor`, so the
  `source-browser-snapshot` path can run it too. Each card gives the title,
  employer, pay range (`parseLaddersPay`: ranges, minimums and hourly rates), location and remote flag, and the Ladders job id from the
  `/job/<slug>_<digits>` link. Links to paid services do not match that path
  and are never read as listings. A scan with zero cards throws, so a markup
  change shows up as a scan error, never as an empty result.
- **Job pages** (`parseLaddersJobPage`, `mergeLaddersJobPages`, PANT-3143).
  A card carries no description, so the scan reads each listing's job page
  in the same session, at most `MAX_LADDERS_JOB_PAGES` (15) a scan
  (`settings.descriptionDetails`). Each page is read once: `raw.ladders.page`
  records that it was, and later scans carry its description, `applyUrl`
  and `paywalled` forward from the stored gig.
  - The description comes from the JobPosting JSON-LD, else the page's
    description block, else the card's own text. A block in an offer
    container, or a short upgrade teaser, does not count.
    `raw.ladders.description` says which one was used (`page`, `card`) or
    `title-only` when none was, the same case `assessGig()` reports as a
    title-only assessment.
  - The application link is the first Apply link whose target leaves
    theladders.com, unwrapped from a Ladders redirect. It is stored as
    `Gig.applyUrl`, so `applyTargetUrl()` applies at the employer's ATS.
    A link whose label, target or container reads as an offer is skipped.
  - A job URL that lands on an upgrade page (`/premium`, `/upgrade`,
    `/pricing`, `/checkout`, ...), or a page with no description and no
    application link whose headings sell an upgrade, is `upsell`. The gig
    keeps its Ladders URL, is marked `paywalled`, and gets no `applyUrl`
    from it, so `evaluateAutoFire()` refuses it unless an employer link is
    known (PANT-1965).
- **Alert emails** (`parseLaddersAlertEmail`). The Gmail digest source
  parses mail from `theladders.com` without the LLM. It handles new-match,
  "<Company> is hiring" and pay-band digests. A company-hiring email names
  the employer once, and every listing in it inherits that name. A pay-band
  email's band is used as the pay floor only when the listing shows no pay
  of its own.
- **LinkedIn reposts**. A LinkedIn job whose company is "Ladders" is a
  repost. `enrichLaddersReposts` (from `linkedin.ts` and `linkedin-feed.ts`,
  at most `MAX_REPOST_DETAILS` per scan) reads the public posting page. From
  it the repost takes the pay, the industry hint
  (`raw.ladders.industryHint`), the closed banner and the off-site Apply
  URL. That URL becomes `Gig.applyUrl`, so the repost merges with the direct
  Ladders listing. "Ladders" is cleared as the company, because it is the
  reposter, not the employer.
- **Closed postings** (`Gig.closed`). Two notices count:
  - "Not currently accepting applications" on LinkedIn.
  - The Ladders closed state on a card, an email or a posting.

  Either is a positive signal. `recordScan` flags the stored gig
  unavailable on that scan even for an incremental source, and it never
  inserts a closed gig it has not seen before.
- **The apply driver** (`apply/engine/drivers/ladders.ts`): see the
  Ladders entry under "Apply engine".
- **Not live-verified.** No Ladders account was available while this was
  built. The page URLs, the login and profile paths in `origins.ts`, the
  card, email and form markup, and LinkedIn's posting-page selectors are all
  written against invented fixtures. Confirm them against live pages before
  relying on them.

## Aggregator boards with their own matching (`src/lib/sources/match-board.ts`, `match-board-setup.ts`, `match-board-check.ts`, PANT-1961)

TalentHop (`talenthop.ts`) and Jobgether (`jobgether.ts`) rank every job
against a resume and preferences stored on the board itself. Such a board
is only as good as its own setup. With no resume, or preferences that say
"junior, hybrid, internship", its matches page fills with unrelated roles
and the roles that fit get a low score. Their listings mostly link out to
the employer's own ATS, which is where the application happens.

- **The source.** Each board is a `MatchBoardSpec` (id, origin, matches
  and preferences pages, listing path) passed to `defineMatchBoard()`.
  Adding a board means writing a spec and calling `registerSource()`; the
  extractor and the check stay as they are. The source is
  `auth: "browser-session"`, `browserPreferred` and `incremental` (a matches
  page is a ranked slice, so a listing missing from it proves nothing). It
  reads the signed-in matches page through `settings.cdpUrl` (an attached
  browser) or a stored session (`settings.sessionStatePath` or the session
  backend). It throws when none of them is set. `settings.pageUrls` and
  `settings.preferencesUrls` override the page URLs per install.
- **The card reader** (`extractMatchCards`, a `pageExtractor`) runs in the
  live page and on saved HTML.
  - A card is the smallest element around a listing link that holds no
    other listing link.
  - From each card it reads the title, employer, pay, location / remote
    flag, the board's match score ("92% match", `data-match-score`,
    "4.5/5", "0.92"), the closed notice and the out-link.
  - A legacy job or offer id must contain a digit, so menu routes such as `/jobs/saved`
    are never read as listings.
  - Zero cards throws, so a markup change shows up as a scan error.
- **The board's score** is stored as `Gig.boardMatchScore` (0-100, column
  `board_match_score`), with the board that gave it in
  `Gig.boardMatchSource` (column `board_match_source`). When the board's
  listing merges into a gig another source stored first, the score is
  written onto that gig (and the primary source's later scans keep it);
  nothing else of the gig is overwritten. The dashboard's score column,
  the gig panel and the shortlist app's row line show it beside
  gigradar's own score, labelled with the board. It is never read by the
  gate, the tiering or the sort.
- **The employer ATS link.** The out-link is unwrapped from the board's
  redirect (`redirect=`, `dest=`, `url=`) by `resolveJobUrl()` and stored
  as `Gig.applyUrl`. A redirect to an unknown host is kept as it is.
  `listingIdsOf` adds the ATS job identity (e.g. `greenhouse:4012345`), so
  the board gig merges with the same job from any other source.
  `enqueueGigForApply` queues it at `applyTargetUrl(gig)`, which is the ATS
  URL whenever `applyUrl` names an ATS job. The apply loop therefore uses
  that ATS's driver and never the board.
- **The setup check** (`checkMatchBoardSetup`, pure) reads the board's
  preferences page with `extractBoardPreferences`. That covers checked
  boxes and radios, selected options, filled inputs and pressed or
  selected chips, each under its group's label, plus the resume area. The
  check compares them with `expectedBoardPreferences(config)`:
  - roles come from `profile.roles`;
  - the pay floor comes from `applicationTerms`, else the lowest
    engagement-profile `minRate` (annual first);
  - work mode is "remote" when every group is `remoteOnly`;
  - seniority comes from the role titles;
  - schedule comes from the engagement types;
  - location is `homeBase.city` when not remote-only.

  The source's `settings.expect` overrides any of them. The check also
  flags match scores that look unconfigured: none shown, all equal, a
  median below 50, or 30% or more entry-level titles. Each finding names
  the board's own setting label and the exact change to make.
- **Running it.** `npm run sources:board-check -- --source jobgether`
  checks the live board. Pass `--preferences <file>` / `--matches <file>`
  for saved pages, `--scores-only` to skip preferences, `--json` for JSON.
  Without a matches page it scores the board's stored gigs
  (`listBoardGigs`), including its listings merged into another source's
  gig. The command exits 2 when there are findings. The MCP tool is
  `check_board_setup`. Both raise one warning issue (source
  `board-setup:<id>`, so a successful scan does not resolve it) listing
  the settings to change, and resolve it once the board is set up right.
  Config is resolved (`loadConfig()`) only for a live page read; otherwise
  the raw document is used.
- **TalentHop (PANT-3247, #638).** Under `https://www.talenthop.com/candidates-dashboard`,
  read matches from `dashboard`, selected preferences from `job-alerts` and
  resume information from `job-settings/resumes`. Read `/apply-with-ai/<id>`
  links without activating Apply. Keep the page overrides above. Only
  `job-tracker` supplies application status. Require application statuses or
  explicit empty-list text there so a dashboard redirect cannot imply an
  empty tracker. Reject missing pages and sign-in prompts on every read.
- **Not live-verified.** Check these boundaries with synthetic rendered pages,
  including both obsolete routes. Card and preferences markup use invented fixtures
  (`src/lib/sources/__tests__/fixtures/talenthop-*.html`,
  `jobgether-*.html`). Confirm them against live pages before relying on
  them.

## Major job boards (`src/lib/sources/job-boards.ts`, `trackers/job-boards.ts`, `apply/engine/drivers/job-board-apply.ts`, PANT-1963)

Indeed, ZipRecruiter, Dice, Glassdoor, Built In and Wellfound are both
sources and trackers. Indeed and ZipRecruiter also have submit drivers for
their one-click apply. Every listing is keyed by
`store/listing-identity.ts` `jobBoardListing()` as `<board>:<id>`: Indeed
`jk`, ZipRecruiter `jid` or `/k/l/<id>`, Dice's job-detail id, Glassdoor
`jl`, Built In's numeric job id, and Wellfound's job id. The source, the
tracker and the dedupe all read the same id.

Monster (PANT-3981) is a source only, with no tracker or submit driver
yet. Its id is the UUID in `/job-openings/<slug>--<uuid>`. Its
robots.txt (read 2026-12-29) disallows the recommended and saved feeds, so
it reads only `/jobs/search?q=` pages. [Monster’s terms](https://www.monster.com/inside/terms-of-use)
prohibit automated extraction. Presets leave Monster off. Enable it separately
only with permission from Monster. Its sign-in and profile addresses
are guesses and have not been live-verified.

- **Sources** (`job-board-sources.ts`; Wellfound in `wellfound.ts`).
  - Each is `auth: "browser-session"`, `browserPreferred` and
    `incremental`. It needs `settings.sessionStatePath` (a captured
    storageState file) or the Portunus session backend. Without either,
    the scan throws with a pointer to this section. Built In's signed-in
    pages are a separate source, `builtin-signed-in`, so the public
    `builtin` source keeps working with no session.
  - Each source reads the board's recommended feed and a remote search by
    default (`pageUrls` in each `*_SPEC`). The owner adds their own search
    pages in `settings.searchUrls`, as a string or a list. A search query
    is the owner's data, so the core ships none. URLs off the board's own
    host, plain http and URLs with userinfo are dropped.
  - One spec-driven card reader (`extractJobCards`, a `pageExtractor`)
    serves every board. A card is the largest element around one listing
    link that holds no other listing link. Each card gives:
    - the title, employer, pay and location, with the remote flag;
    - the board job id;
    - the employer's ATS link, when the card shows one. Wrapped out-links
      (`url=`, `dest=`...) are unwrapped. The link becomes `Gig.applyUrl`.
    - whether the card offers the board's one-click apply
      (`raw.oneClick`);
    - the closed state.
  - Nav, header and footer links are skipped. Zero cards throws, so a
    markup change shows up as a scan error, never as an empty result.
  - The extractor declares no named helpers, because tsx's `keepNames`
    would wrap them in a `__name` call the live page does not have.
    `sources/__tests__/job-boards.test.ts` checks this through esbuild.
- **Trackers** (`trackers/job-boards.ts`; Wellfound's live-verified one
  stays in `trackers/wellfound.ts`).
  - Each reads the board's applied list (`listUrl`) with the source's
    session. Built In's tracker reads `builtin-signed-in`'s session.
  - One row per listing link gives the title, employer, status label, date
    and job id. The reconciler matches a row to a stored gig by job id
    first, so a public Built In gig matches the signed-in applied list.
  - Labels are `COMMON_LABELS` plus each board's own. An unknown label is
    reported verbatim, never guessed.
  - A page that is not the list (the board redirected to sign-in) throws.
    So does a list with no rows and no empty-list message.
- **Cross-board dedupe.** One job is one gig:
  - `store/gigs.ts` `linkDuplicateGig` links a new listing to a stored gig
    that shares a listing id: the board id, or the employer ATS posting
    from `atsListingId()` on `url` or `applyUrl`.
  - When either gig comes from a job board (`JOB_BOARD_SOURCE_IDS`), it
    also links on the same employer and normalised title
    (`sameCompanyRole`), even before anyone applied. On other sources that
    match still needs an earlier application.
  - On the apply side, `apply/dedupe.ts` `findDuplicateApplication` treats
    an application to a gig that shares a listing id as a duplicate at any
    age. This sits beside PANT-1964's job-URL identities. So a second
    board's copy of a job already applied to is closed as `duplicate` when
    it is claimed.
- **Submit drivers** (`drivers/job-board-apply.ts`): Indeed Apply and
  ZipRecruiter 1-Click. See the entry under "Apply engine". A posting that
  applies on the employer's site is refused by the board driver and is
  applied through `gig.applyUrl` with that ATS's own driver.
- **Not live-verified.** No signed-in session on any of these boards was
  available while this was built. These were all written against invented
  fixtures:
  - the page and list URLs, and the login paths in `origins.ts`;
  - the listing URL shapes;
  - the card, applied-list and apply-form markup;
  - the status and control wording.

  Confirm them against live pages before relying on them.

## Free-tier long-tail boards (`src/lib/sources/free-boards.ts`, PANT-1965)

Remotive, Himalayas, We Work Remotely, Lensa, Jooble, SimplyHired and
Hiring Cafe are sources only. They are read on free tiers, and they are
read-only.

- **Feeds** (`auth: "none"`, `incremental`).
  - Remotive reads its public JSON API, Himalayas its JSON API, and We
    Work Remotely its RSS feed.
  - The owner can point a source at other feeds on the same board with
    `settings.feedUrls`. URLs off the board's own https host, and payment
    routes, are dropped.
  - Each gig links back to the board's own listing, as Remotive's terms
    ask.
  - The default feeds are one programming category each. Remotive asks
    for at most about four reads a day, so schedule accordingly.
- **Browser boards** (`jobBoardSource`, the same reader as "Major job
  boards").
  - Lensa, Jooble, SimplyHired and Hiring Cafe answer a plain fetch with a
    bot wall. They are read from public pages or the owner's free signed-in
    session, through `settings.sessionStatePath` or Portunus. The browser
    extension's page extractor reads them too.
  - Owner searches go in `settings.searchUrls`.
- **Employer ATS link.** The employer's ATS link becomes `Gig.applyUrl`
  wherever the board shows one: a card link, Himalayas'
  `applicationLink`, or a link in a feed description.
- **Himalayas (PANT-3142).** Its apply button needs a sign-in, its
  `applicationLink` often points back at Himalayas, and its pages sit
  behind a verification check.
  - Any `applicationLink` off himalayas.app (an ATS or the employer's own
    careers page) becomes `Gig.applyUrl`; otherwise the first ATS link in
    the description does. With neither, `raw.applyLink` says no direct
    employer link was found.
  - A Greenhouse, Lever, Workable, Ashby, Rippling, Breezy or
    SmartRecruiters link is named in `raw.applyPlatform` (the
    `platformForUrl()` id).
  - Every Himalayas gig is `Gig.visibleBrowserOnly` (the
    `gigs.visible_browser_only` column). Nothing reads such a board page
    headless: `researchEmployerAndGig()` reads the employer's `applyUrl`
    in its place, or reads nothing and says to open the listing in a
    visible browser.
- **Free-only.**
  - No source subscribes, starts a trial, enters payment details or clicks
    an upsell. The sources only GET pages and read them, and
    `free-boards.test.ts` checks the source text for click, fill and POST
    calls.
  - A card or feed item gated behind payment (`PAYWALL_PATTERN`: "upgrade
    to apply", "premium members only", a `/pricing` link on the card...)
    is stored with `Gig.paywalled` (the `gigs.paywalled` column). A free
    account wall and an upsell button next to a free listing are not
    paywalls.
  - A list page that lands on a payment route (`isPaymentPath`) is
    skipped. A scan whose every page did so throws instead of reporting
    an empty result. A feed answering 402, or redirecting to a payment
    page, throws.
  - `evaluateAutoFire()` refuses a paywalled gig unless the employer's ATS
    link is known. Agents get the same answer through `check_submit`.
- **Read-only, and the off switch.**
  - No SubmitAdapter or engine driver is registered for these boards, so
    there is no board-side apply. A gig is applied through its employer
    ATS link and that ATS's own driver.
  - Each board is its own `sources[]` entry, so `enabled: false` turns it
    off.
- **Dedupe.**
  - Every board is in `JOB_BOARDS`, and listings are keyed by
    `jobBoardListing()`:
    - Remotive: the numeric job id, with remotive.io folded into
      remotive.com;
    - Himalayas: `company/slug`;
    - We Work Remotely: the listing slug;
    - Jooble: `/desc/<id>`;
    - SimplyHired: `/job/<id>`;
    - Lensa: the trailing job id;
    - Hiring Cafe: `/viewjob/<id>`.
  - So a repost merges with any other board's copy, on the same ATS
    posting or the same employer and normalised title. A merged copy is
    refused a second application.
- **Verified live, 2026-12-05.** The Remotive and Himalayas JSON feeds and
  the We Work Remotely RSS feed answered a plain GET, and their field names
  and listing URL shapes come from those responses.
- **Not live-verified.**
  - Lensa, Jooble, SimplyHired and Hiring Cafe (403 to a plain GET):
    their page URLs, card markup, listing URL shapes (Jooble's comes from
    its robots.txt), and the sign-in and profile addresses in `origins.ts`.
  - The paywall wording on every board.

  All of these were written against invented fixtures. Confirm them
  against live pages before relying on them.

## Local openings (`src/lib/sources/local-openings.ts`, `src/lib/local-openings/`, PANT-3982)

The `local-openings` source reads openings from local employers' own careers
pages. The Local / in-person focus preset turns it on. Its gigs are ordinary
`Gig`s in the normal gig list; there is no separate tab.

- **Which pages.** The owner lists them in the source's
  `settings.pages`: `[{ "url", "category"?, "askFor"? }]`, or one page per
  line as `url | category | ask for`. Core ships no employer list. Categories
  are `hospitality`, `retail`, `trades`, `clinic`, `school` and
  `small-business`.
- **Adapters and their terms** (`local-openings/adapters.ts`). Each adapter
  records the terms it read and the date it read them, and every gig and lead
  it produces carries that note.
  - `employer-page` checks robots.txt (user agent `gigradar`) before it
    fetches a page, and fetches nothing robots.txt closes. It reads only the
    schema.org `JobPosting` data the employer publishes for search engines.
  - `owner-tab` reads a page the owner opened in their own browser tab and
    handed over through the `read_local_openings_page` MCP tool
    (`local-openings/owner-tab.ts`). gigradar makes no request of its own.
  - Neither adapter reads Google Maps, Yelp or any other directory whose
    terms forbid it. An official-API adapter (for example a public jobs API)
    is a follow-up.
- **A gig needs its own listing URL.** Postings without one, pages that
  publish no posting data, and pages robots.txt closes go to the "check this"
  list (`store/local-leads.ts`, table `local_leads`), never into gigs. The
  MCP tools `list_local_leads` and `dismiss_local_lead` read and clear that
  list.
- **Distance.** The source keeps every opening a page states. The gate's
  `distance` rule compares the posting's stated coordinates with the owner's
  home base and `Needs.radiusMiles`, and records the reason.
- **How to apply** (`local-openings/how-to-apply.ts`, `Gig.howToApply`,
  stored in the `gigs.how_to_apply` column). Each action appears only when
  its evidence is present:
  - `apply-online`: the listing's URL or the apply link it names.
  - `contact`: an email or phone number the employer published, with the
    page it was published on. The role comes from the employer's own label,
    never a person's name.
  - `walk-in`: requires a stated street address on a non-remote posting,
    and either listing text that invites applying in person or a category
    where walk-ins are usual (`hospitality`, `retail`, `small-business`).
    It adds a map search built from
    the address alone, the role to ask for (the owner's `askFor` or a
    category default such as "the store manager"), and why walking in is
    reasonable. An off-peak window is always marked `estimate: true` and
    gives its basis.
  The MCP gig app's "How to apply" card and the fallback page's chips render
  these actions and nothing else.

## Custom LLM sources (`llm-custom-sources` epic)

**Workday sites skip all of this (#463).** A custom source whose `url` is
`https://<tenant>.wdN.myworkdayjobs.com/<site>` is read from the site's
public JSON endpoint (`POST /wday/cxs/<tenant>/<site>/jobs`,
`src/lib/sources/workday-cxs.ts`): no browser, LLM credential, recipe or
sign-in. The search text and filters in the URL are kept. At most 1000
openings are read; a page that fails after others were read throws a
`PartialSourceFetchError`. `customAuth: "browser-session"` opts out.

**A Workday site by tenant and site id (#563).** `kind: "workday"` routes a
source entry to `workdaySourceFor()` (`src/lib/sources/workday-source.ts`);
no tenant is named in core. Settings (checked by the config schema,
`src/lib/sources/workday-settings.ts`): `host` (`<tenant>.wdN.myworkdayjobs.com`,
or `wdN.myworkdaysite.com` with `tenant`), `site`, and optionally
`searchText` and `appliedFacets`. The scan reads the same JSON endpoint.
A 401/403/429, or a web page in place of the list, throws a
`VerificationChallengeError`: the runner reports it with the list page and
the `import_source_snapshot` call, and `source_runs` records
`headless-blocked`, never an empty board. The source's page extractor reads
the list page's `a[data-automation-id="jobTitle"]` rows (with `locations`,
`postedOn`, `remoteType` and `time`; these names were written against a
hand-made fixture, not checked on a live page) in a signed-in browser or
from saved HTML, and also accepts the endpoint's own rows (`{ jobPostings }`)
read by the signed-in page. `settings.browserPreferred` with a `cdpUrl`
reads the list page in that browser first.

The biggest fix to this repo's core/user-layer boundary rule since it was
written: an owner can point gigradar at **any** job site — Monster, a niche
board, gun.io, anything — purely through `config.json`, with `kind:
"custom-llm"` on a `SourceConfig`. No TypeScript, no PR to this repo. See
`.pHive/epics/llm-custom-sources/docs/design-discussion.md` for the full
alternatives-considered discussion.

- **`SourceConfig.kind?: "custom-llm"`** (`src/lib/types.ts`,
  `src/lib/config/schema.ts`) — the one new field distinguishing a custom
  source from a hand-written adapter's config entry.
- **`Source.fetch()`** gains an optional trailing `apiKey?: string`
  parameter (`src/lib/sources/source.ts`). Every hand-written adapter
  ignores it (TypeScript's structural typing already allows an
  implementation to declare fewer parameters than the interface) — only
  `customLlmSource` reads it, to construct its own Anthropic client,
  resolved by the caller (`runner.ts`), never module-scope.
- **`src/lib/sources/custom-llm-source.ts`** — `customLlmSource: Source`,
  the single, generic `Source` object every `kind: "custom-llm"`
  `SourceConfig` routes to. Deliberately **not** registered via
  `registerSource()` — `runner.ts`'s `getSource(sc.id) ?? (sc.kind ===
  "custom-llm" ? customLlmSource : undefined)` is the ONE shared fallback
  call site every consumer already passes through, not a second entry
  point. Two browser-acquisition paths, chosen by
  `settings.customAuth`: `"none"` (default) is a plain headless
  `chromium.launch()` — cheaper for an unattended scheduler loop, and
  nothing here has been shown to need a visible window; `"browser-session"`
  reuses `withBrowserSession()` (the SAME fetch-time mechanism
  `gofractional.ts`/`ateam.ts`/`wellfound.ts` already use for an
  authenticated read — origin-scoped storageState replay, local vault OR
  Portunus via `sessionBackendFrom()`) — **not** `real-chrome.ts`, a
  deliberate refinement over the design doc's initial guess:
  `real-chrome.ts`'s spawn-then-attach is specifically for the
  login/capture moment (a live OAuth handshake), while replaying an
  already-captured session at fetch time is exactly what
  `withBrowserSession()` already does for every other browser-session
  adapter.
- **`src/lib/sources/custom-source-recipe.ts`** — the cost/latency-avoidance
  design (design-discussion.md §5): re-deriving page structure via an LLM
  call on every single scheduler cycle would be slow and expensive for a
  site whose layout is stable between scans. `CustomSourceRecipe` is a
  reusable, cacheable CSS-selector recipe (`listItemSelector`,
  `titleSelector`, `urlSelector`, optional `companySelector`/
  `nextPageSelector`) — keyed on real DOM structure, deliberately NOT
  aria-snapshot refs (`[ref=eN]`, only valid within one snapshot call, not
  stable across page loads). `readRecipe()`/`writeRecipe()` persist it as
  plain JSON at `<getDefaultDataDir()>/custom-source-recipes/<sourceId>.json`
  — a fundamentally different, non-sensitive, regenerable tier from
  `config.json`'s user-authored/schema-validated/encrypted settings, so a
  background recipe refresh never re-validates or re-encrypts the whole
  config document. `extractWithRecipe(page, sourceId, recipe)` is a pure
  Playwright selector walk — **zero LLM calls** — returning `null` (not
  `[]`) when the recipe looks stale (the selector matches zero elements, or
  every matched item is missing both title and url), which signals the
  caller to fall back to `deriveRecipeAndExtract(page, sourceId, hint,
  apiKey)`: reads `page.content()` (raw HTML, capped at
  `MAX_HTML_CHARS=150_000`, truncated never erroring), and asks the BYOK
  LLM for both today's listings AND a fresh recipe in one structured tool-use
  call, overwriting the cache. Same BEGIN/END-delimited untrusted-DATA
  framing as every other LLM-page-reading module in this repo. `followPagination()`
  clicks `recipe.nextPageSelector` and re-extracts via the same cached
  recipe (never a fresh LLM call) up to `MAX_PAGES=5` times, deduping by
  `externalId` — a no-op when the recipe has none. The scope of the fast
  path is a deliberate, accepted tradeoff: `extractWithRecipe()` only
  recovers `title`/`url`/`company` via pure selector matching; richer
  fields (`rate`, `remote`, `employmentType`, `postedAt`) require parsing
  free text into structured values, which stays LLM-only.
- **`src/lib/sources/origins.ts`** gains `resolveAllowedOrigins(sourceId,
  cfg)`/`resolveLoginUrl(sourceId, cfg)` — the static `SOURCE_ORIGINS`/
  `SOURCE_LOGIN_URLS` registries are checked first (every existing
  browser-session-auth adapter, unchanged), falling back to
  `cfg.settings.allowedOrigins`/`cfg.settings.loginUrl` second, since a
  custom source's owner-typed id is never in either static registry. Same
  "registry first, config-driven fallback second" shape as `runner.ts`'s
  own `customLlmSource` fallback above — deliberately the identical
  pattern, not a second invented one. Returns `undefined` (never throws)
  when neither has an answer; callers already have their own specific "no
  origin allowlist registered" error for that case.
- **The `/config` UI** (`src/app/config/config-client.tsx`) gets a "Custom
  (LLM)" checkbox per source row (setting `isCustom`/`kind: "custom-llm"`)
  and a "Test extraction now" button (`testCustomSourceExtractionAction`,
  `src/app/config/actions.ts`) that runs the real extraction path against
  the configured URL and previews the result before the user commits to
  scheduling it.

**No-fabricated-data discipline, same as every other module in this repo**:
every LLM-derived field mirrors `Gig`'s own optionality — a field the page
doesn't show stays unset in both the recipe-derivation tool schema and the
extraction prompt's own instructions, never guessed.

## Verification-challenge co-pilot (`verification-copilot` epic)

A Cloudflare/bot-detection "verification" interstitial hitting a
browser-session-auth source used to surface as an indistinguishable generic
fetch failure. This epic makes it a distinct, actionable signal, then gives
the owner a real, one-click way to go clear it.

### Detection (`src/lib/sources/verification-challenge.ts`)

`isVerificationChallengeContent(text)` — deliberately conservative, matching
only specific known phrases ("performing security verification", "checking
your browser", "verify you are human", or "just a moment" co-occurring with
"cloudflare" — the real interstitial's actual observed content), never a
broad "this looks suspicious" heuristic; a false positive here would
degrade the whole signal this epic exists to make trustworthy, while a
false negative just falls through to whatever generic failure the caller's
own `isAuthenticated` check already produces — no worse than before. Wired
into `browser-session.ts`'s `withBrowserSession()` — the ONE place every
browser-session-auth adapter already goes through — right after
`page.goto(url)` and before the source's own `isAuthenticated` check: a
match throws `VerificationChallengeError`, a distinguishable error type
(checked via `instanceof`, never message-string parsing) carrying
`sourceId`/`url` as named fields.

`runner.ts`'s per-source `errors[]` entries gain optional
`needsVerification`/`blockedUrl` fields, set only when the caught error is
a `VerificationChallengeError`. `scheduler/index.ts`'s issue-raising branches
on `e.needsVerification` to raise a DISTINCT `"Needs human verification"`
issue (via `raiseIssue()`, see "Severity-tiered issue signaling" in the
roadmap below) carrying `{sourceId, blockedUrl}` in `context`, instead of
the generic `"Source fetch failed"` issue every other error still raises.

### The co-pilot session (`src/lib/auth/verification-copilot-session.ts`)

Same `globalThis`-pinned-map + idle-timeout idiom as `session-capture.ts`/
`assist-session.ts` (survives Next.js dev HMR; one session per `sourceId` at
a time). `openCopilotSession(sourceId, url, storageStatePathSetting)` spawns
a real, human-drivable Chrome via `real-chrome.ts` (unmodified — this is
exactly the "human needs to interact live with a real, non-fingerprinted
browser" moment that module exists for), loads the source's already-captured
session via `readStorageStateFile()` + `filterStorageStateToAllowlist()`
(`browser-session.ts`, unmodified — origin-scoping stays safety-critical
and is never skipped for this path either), and navigates to the exact
blocked `url` from the raised issue's `context`, so the human sees exactly
the state that failed. `getCopilotPage(sessionId)`/`closeCopilotSession(sessionId)`
round out the lifecycle; `closeCopilotSession()` is idempotent.

### `/issues` UI

An issue titled `"Needs human verification"` renders "Open browser to help
clear it" (`openCopilotSessionAction`, `src/app/issues/actions.ts`,
resolving the source's raw `sessionStatePath` setting from config first).
Once open: "Check if it looks cleared" (`checkCopilotReadinessAction`,
wrapping `checkCaptureReadiness()` above against the co-pilot session's live
page) is purely advisory — it never itself closes the session or resolves
the issue, same discipline Capture Login's own readiness check already
established. "I'm done" (`finishCopilotSessionAction`) always closes the
browser session AND resolves the issue together, in one action — never one
without the other.

An `"Application needs human verification"` issue from the apply loop gets
the same co-pilot, keyed on the issue's `applyQueueId` instead of a source:
see "Challenges go to the person" under the apply loop below.

## LLM+Playwright profile-assist (`profile-assist` epic)

Populates `Profile.roles`/`Profile.skills`/apply-profile fields with the
help of a real LLM driving a real Playwright page, at `/profile-assist`
(`src/app/profile-assist/`) — three autonomy modes, all sharing the same
underlying mechanisms rather than three forked implementations:

- **`src/lib/apply/profile-suggest.ts`**'s `suggestProfileFields()` —
  single-shot, read-only: one Anthropic call over
  `page.locator("body").ariaSnapshot({ mode: "ai" })`, forced structured
  tool-use output, the BEGIN/END-delimited untrusted-DATA prompt-injection
  framing every later LLM-page-reading module in this repo reuses
  (`capture-guidance.ts`, `custom-llm-source.ts`,
  `custom-source-recipe.ts` all trace back to this pattern).
- **`src/lib/apply/profile-assist-loop.ts`** — this repo's first
  multi-turn LLM tool-use loop, driving a real, live Playwright `Page`
  across many turns via `read`/`click`/`fill`/`ask_human`/`done` tools.
  **Ref-based targeting, not CSS selectors**: the AI-mode aria snapshot
  annotates elements with `[ref=eN]`, and `page.locator("aria-ref=eN")`
  resolves them back to real locators — the same mechanism Playwright's own
  official MCP server uses. Before executing any `click`/`fill`, the
  proposed ref is validated against the refs actually present in the most
  recent `read()` result — a ref that wasn't just read is rejected as a
  tool error, never silently executed, so even a successfully-injected
  instruction can only ever act on real, currently-visible elements. `mode:
  "guided" | "full-auto"` (`advanceLoopTurn()`) share this ONE
  implementation rather than a forked second copy — guided mode stops for
  human approval before a mutating action, full-auto doesn't. A hard
  per-session turn cap (`MAX_TURNS = 40`) bounds a runaway loop's cost.
  Same `globalThis`-pinned session-state idiom as `session-capture.ts`.
  The intentional guardrails on each model call, kept by the PANT-2171
  harness audit:
  - `MAX_TURNS` bounds model calls and live browser actions per session.
    A turn that fails still counts toward it.
  - `max_tokens: 16000` bounds each turn's cost. Claude Opus 5 thinks by
    default and the ceiling covers thinking plus the tool call, so it is
    sized above the tool call alone.
  - `tool_choice: {type: "any", disable_parallel_tool_use: true}` makes
    each turn exactly one tool call, which the approval and
    client-fulfillment states depend on. Claude Opus 5.5, Sonnet 5.5 and
    Fable 5.1 reject a forced `tool_choice`; moving the loop to one of them
    means `auto`, a prompt instruction, and a retry when no tool call
    comes back.
  - A `refusal` or `max_tokens` stop raises an error and leaves the
    partial response out of the history, so the turn can be retried.
  - Ref and coordinate validation, guided-mode approval, and the
    instruction to fill only values found in the applicant data.

## Submit policy (`src/lib/apply/submit-policy.ts`, `autofire.ts`, `submit-runner.ts`)

Whether and when an application is sent is the owner's setting,
`Config.submitPolicy`, not a rule of the core:

| Mode | Meaning |
| --- | --- |
| `manual` | gigradar never submits. The owner applies and records it. |
| `on-approval` | A draft is submitted when the owner approves it. No tier/band check: the owner approved that draft. |
| `graduated` | The `Config.autoFire` rules decide (per source/tier, after `minApprovals` approvals; then green + in-band). An omitted policy in an existing config means this, so configs from before the policy existed behave the same. |
| `auto` | A gig that passes the checks is submitted with no per-draft approval. Fit check: tier in `autoTiers` (default green) and, unless `requireInBand: false`, in-band for the same group (the group an override named, when one did). Today the scheduler only attempts this right after it auto-drafts a green, in-band gig; drafts that already exist, or that a cap, dry run or failure held back, are not retried on a later cycle (tracked in #263). A tier-scoped override narrows, never widens: an `auto` override for a tier only fires when that tier is also in `autoTiers`. |

A new install starts in `manual` (PANT-5048): the first save of a config
(`saveConfig()` with no config.json yet) writes `submitPolicy: { default:
"manual" }` unless the save names a policy itself, and the dashboard, Today
strip and `get_submit_policy` show `manual` while there is no config at all
(`rawDefaultSubmitMode()`). An existing config that never set a policy is
not rewritten and keeps `graduated`.

`submitPolicy.default` is the mode; `overrides` (matched on
`sourceId`/`tier`/`groupId`, first match wins) change it per gig.
`dailyCap` caps the applications recorded in a rolling 24h, counted
across every source and channel, for `on-approval` and `auto`; omitted, it
defaults to 3 (`DEFAULT_SUBMIT_DAILY_CAP`), and an override's own
`dailyCap` takes precedence for the gigs it matches
(`resolveSubmitDailyCap()`; `graduated` uses each rule's own, counted the
same way). `dryRun` records passing
decisions as not fired and sends nothing. `autoFire.killSwitch` stops
every mode. An agent (MCP `engage_kill_switch`/`set_submit_policy`) may
turn it on but never off; only the owner clears it, from the dashboard,
and every change records `killSwitchSetBy` (`owner`/`agent`) and
`killSwitchSetAt` (`src/lib/apply/kill-switch.ts`, enforced again in
`saveConfig`). The scheduler re-reads the config at the start of every cycle,
so a kill switch or policy change reaches a running scheduler on its next
cycle; if that reload fails the cycle is skipped.

- **One decision engine.** `evaluateAutoFire(gigKey, config, {channel})`
  resolves the mode, then runs the shared checks: kill switch, a
  `SubmitAdapter` for the source (skipped for `channel: "agent"`, a caller
  that submits by its own means, e.g. an agent filling the form in a
  browser), a draft that isn't rejected or in flight and passes the content
  sanity check, a fresh gig, the daily cap. Every call writes one
  `autofire_decisions` row with its reasons.
- **Two routes** (#540). `evaluateAutoFire(..., {route})` takes `"draft"`
  (the default: a stored draft is sent, so the draft checks apply) or
  `"browser"` (an agent fills the form itself; implies `channel: "agent"`).
  The browser route skips draft existence, status and content sanity, and
  keeps what applies to a form fill: listing fresh, not paywalled, kill
  switch, mode, research gate, employer cap and slots, daily cap and dry
  run; `check_submit` adds already-applied and the scam gate. Under
  `on-approval` it still needs an approved draft. `check_submit` defaults
  the route to `draft` when a draft is stored, else `browser`, and records
  its advisory verdict through the same audit row.
- **Priority levels in the fit check** (#540). With `apply.priorityLevels`
  configured, `submitPolicy.eligibleLevels.graduated` / `.auto` list the
  level ids a submission in that mode accepts: a gig `assignPriorityLevel()`
  places in an eligible level passes the fit (tier/band) check; any other
  gig gets the tier/band check as before. Ids must name a configured level
  (schema). With no levels configured, or no list for the mode, nothing
  changes. Check pay never refuses a send in any mode: a decision that
  passes only adds the note "pay unknown: the posted figure needs a check".
- **Named refusals** (#540). Every refusal comes back in `refusals` as
  `{rule, configKey, reason}`: the one rule that refused (`kill-switch`,
  `mode`, `approval`, `fit-tier`, `fit-band`, `daily-cap`, `dry-run`,
  `employer-cap`, ...) and the config key that controls it (for example
  `autoFire.killSwitch`, `submitPolicy.overrides[0].mode`,
  `submitPolicy.dailyCap`, `submitPolicy.eligibleLevels.auto`), or `null`
  for a fixed check (draft missing, stale or paywalled listing, already
  applied). `reasons` keeps the same strings as before.
- **Missing information** (#657). No tier, no fit score, no draft and
  unknown pay are not blocking reasons. Each kind has an owner setting,
  `submitPolicy.missingInfo.{tier,fitScore,draft,pay}`: `block` or `allow`.
  The defaults keep earlier behavior: tier `block`, fit score `allow`,
  draft `block`, pay `allow`. Tier, fit score and pay are judged in
  `graduated` and `auto`. `graduated` always needs a tier, because its rule
  is picked by tier, so `tier: allow` has no effect there. A missing draft can be allowed only on the draft
  route, for `channel: "agent"`, outside `on-approval`. That channel is an
  agent filling the form itself, and also gigradar's own apply loop
  (`apply-loop.ts`), which fills the form from answer memory. A submit
  adapter has nothing to send, so for it a missing draft always blocks. A refusal
  for missing information carries `missing: <kind>`. An allowed kind adds
  the note "allowed with missing information: ... (submitPolicy.missingInfo.X
  = allow)" to the `autofire_decisions` row. `check_submit` returns
  `blocking` (kill switch, caps, already applied, mode, rejected draft, and
  missing information no setting can allow: a tier in `graduated`, a draft
  for a submit adapter) apart from `missingInfo`. It takes `posting` (pay,
  description, engagement type, location) that the agent has read, saves it
  on the stored gig, and scores the gig again before it decides. Pay given
  this way goes through the same pay check as a scanned figure ("check
  pay"), and a minimum above the maximum is refused. A gig held as a
  possible scam keeps its stored text and pay, stored or not: an agent's
  reading never lifts that hold. Only its engagement type and location are
  saved, so a description that sets off the screen keeps a stored job held
  until the next scan refreshes its text.
- **Score first** (#749). `evaluateAutoFire()` and the apply loop score a
  stored job that was never scored (`scoreUnscoredGig()`) before they judge
  it, so `tier: allow` never passes a job whose title has a red keyword. A
  posted pay below every private floor is refused (rule `pay-floor`) on
  every route in every mode but `manual`.
- **Rolling back** (#749). The config schema is strict: a build refuses the
  whole config when it meets a key it does not know. Before going back to a
  build older than `submitPolicy.missingInfo` (or `apply.unknownPay`),
  remove that key from `config.json`, or the older build loads no config.
- **Unknown pay** (#657, `src/lib/matching/pay-unknown.ts`). A gig whose
  listing posts no figure is marked `payUnknown`. That marker is separate
  from the match band (where a gig with no rate counts as in-band) and from
  "check pay". It shows in `list_gigs`, the shortlist, the apply queue and
  the application list. `list_gigs({pay: "unknown"})` lists them to find
  the pay. A full-time role with unknown pay is also flagged
  `fractionalPitch`; that is only a flag, and nothing is sent because of
  it. The marker comes from the stored rate, so it clears as soon as pay is
  saved (`check_submit` posting, `resolve_comp_anomaly`), and the gig is
  scored again. By default (`apply.unknownPay: "neutral"`) unknown pay does
  not lower a job in the queue ranking (`scoreQueueCandidate`, and the
  floor-only ranking in `queueRanking`). The job is ranked on the rest of its
  fit, and under a private floor it ranks with the jobs that clear it. A
  right-fit role with no posted pay therefore ranks ahead of the same role
  at a known low rate. `apply.unknownPay: "lowest"` keeps the ranking from
  before #657: unknown pay counts as zero pay, below the jobs that clear a
  floor.
- **One runner.** `attemptSubmit()` (`submit-runner.ts`) evaluates, then
  `reserveApplicationSubmission()` (marks the draft `submitting` and holds
  a slot under the cap, in one transaction) → the resume check (see
  "Resume choice per role") → `adapter.prepare()` → the review screen's
  attached file is compared → `review.submit()` → `recordApplication()`. On
  failure the draft goes back to the status it had (a never-approved draft
  returns to `draft`, not `approved`) and an `error` issue is raised.
  Callers: the scheduler after an auto-draft, the MCP server's
  `submit_application`, and approving a draft under `on-approval` from
  the dashboard or the MCP server (`reviewDraft()`, `review.ts`).
- **Resume choice per role** (`resume-choice.ts`, PANT-1840).
  `chooseResume(gig, applyProfile, override)` is pure and returns the
  resume and a one-sentence reason. Order: the owner's pick for this gig
  (`resume_overrides` table), else the first `applyProfile.resumeRules`
  entry whose title `pattern`, `roleFamily` or `keywords` match, else
  `defaultResumeId`, else the only stored resume. With several resumes and
  nothing that chooses one, the result is `none`: no fallback to the first
  stored resume. Rules are edited in Config (Resumes) and through the MCP
  tool `save_resume_rules`; a rule naming a resume that is not stored is
  rejected on save. `runRadar()` puts the choice on every gig it returns,
  inbox leads included; `stageApplication()` writes the draft against it
  and saves `resumeId` and `resumeReason` in the draft, where the review
  page shows them with a control to pick another resume.
  Both submit paths enforce it:
  - *Adapter path.* `attemptSubmit()` chooses again at send time and
    stops if no resume is chosen or the draft was written against another
    one. `SubmitAdapter.prepare()` receives the file (named
    `gigradar-<content hash>.pdf`) and returns the site's review screen;
    `submitReviewedApplication()` calls `review.submit()` only when that
    screen shows exactly that file name (or no file when no resume is
    stored). An adapter cannot submit without going through this.
  - *Browser path.* `runNextApplication()` (`apply-loop.ts`) passes the
    chosen resume to the engine as `item.resume`; with resumes stored and
    none chosen it parks the item `needs-human` before a browser opens.
    The LinkedIn driver's `reviewErrors()` fails the run when the review
    step lists any file other than the chosen one, both before the policy
    check and again right before the click. Other drivers upload the file
    themselves and have no preselected resume to check.
  A rule's `roleFamily` names a built-in family of titles
  (`role-families.ts`, PANT-3062; today only `teaching`: faculty,
  adjunct, lecturer, instructor, tutor and the like), so a whole kind of
  role maps to a resume without a pattern and without a description.
  Which resume a family gets is the owner's rule; the core ships none.
  Example with invented data (`resumeId` values come from `list_resumes`):
  ```json
  "applyProfile": {
    "resumeRules": [
      { "pattern": "\\b(ai|ml|agentic)\\b", "keywords": ["LLM", "agents"], "resumeId": "resume-ai", "note": "AI roles" },
      { "pattern": "vp|head of|director", "resumeId": "resume-leadership" },
      { "roleFamily": "teaching", "resumeId": "resume-teaching" }
    ],
    "defaultResumeId": "resume-general"
  }
  ```
- **No real `SubmitAdapter` ships in the core yet** (the GoFractional one
  is paused, see the roadmap). Until one is registered, `auto` and
  `on-approval` reach "no SubmitAdapter registered" on the adapter channel;
  the agent channel (`check_submit` over MCP) is how an agent in T3 applies
  through a browser under the same policy.
- **`check_submit` creates nothing** (PANT-3102). For a URL with no stored
  gig, `resolveGigForApplicationUrls()` returns a transient gig instead of
  inserting one; `assessGig()` (`src/lib/apply/assess.ts`, the same
  deterministic gate/tier/band step a scan runs) judges it, and the
  verdict runs `evaluateAutoFire()` and the company cap unchanged inside a
  SQLite savepoint that is rolled back (`withRolledBackSavepoint()`). The
  answer has `key: null` and `assessment` (`full`, or `title-only` with no
  description), and no gig or `autofire_decisions` row is kept. A stored
  gig's check still logs its decision. Only `record_application` inserts
  a gig for an applied URL (`gigForApplicationUrls()`).
- **Which gig an application without a gig key is filed under** (#564).
  `gigForApplicationUrls()` and `resolveGigForApplicationUrls()` make the
  same lookups: a stored gig one of the URLs names, else the one stored gig
  with the same company and role (`sameCompanyRole()`) that has no
  application yet (several, or only gigs already applied to, is no match).
  A new gig goes under the configured source whose host the board URL (or
  else the ATS URL) is on (`sourceForUrls()`,
  `src/lib/sources/source-for-url.ts`: the source's allowed origins, its
  platform's home, a config-driven source's `settings.url`), and under
  `import` only when none is, so board counts, board health and the
  platform chart see it. `record_application` returns `gigMatch`: the key,
  `created`, `by` (`gigKey`, `url`, `company-role`, `new`), the source and
  the reason.
- Rule for contributors: do not add code, tests or docs that forbid a mode
  or make it unreachable from a surface. Guard the mechanism (everything
  goes through `evaluateAutoFire()`), not the owner's choice.

## Apply engine (`src/lib/apply/engine/`)

One engine fills an application form on any applicant-tracking system. A new
ATS is a driver plugin, not an edit to the loop (PANT-1839; the first driver,
Greenhouse, is PANT-1857).

- **Three roles** (`types.ts`):
  - An `AtsDriver` knows one ATS's markup: `matches(url)`,
    `snapshot(html, url)`, `plan(snapshot, answers)` and
    `submitAction(snapshot)`. **Drivers are pure.** HTML goes in and data
    comes out; a driver never touches a browser or the network, so it is
    tested against saved HTML. A driver throws on a page it does not
    understand instead of guessing a state.
  - A `FormActuator` is the only thing that touches a browser: `open`,
    `html`, `url`, `perform(action)`, `close`.
    `createPlaywrightActuator(page)` (`playwright-actuator.ts`) is the real
    one. Its `html()` returns the live DOM with typed, ticked and selected
    state written into attributes, because `page.content()` alone does not
    show them. `createT3PreviewActuator(tools)` (`t3-preview-actuator.ts`)
    drives T3 Code's preview browser through its `preview_*` tools, in a
    background tab revealed only on handoff; the `t3_apply_start` and
    `t3_apply_step` MCP tools relay its calls through the agent
    (`src/lib/apply/t3-relay.ts`, see `docs/t3-integration.md`).
    `createFixtureActuator()` (`testing/fixture-actuator.ts`) is
    the scripted in-memory one that tests use. With `checkSelectors` it
    refuses an action whose selector matches nothing in the current fixture,
    or whose option text is not among the rendered options.
  - `runApplyItem(item, deps)` (`run.ts`) runs one application through
    injected ports. It imports no store and no browser.
- **What a driver returns.** A `FormSnapshot` has a `state` (`form`,
  `confirmation`, `human-verification`, `closed`, `already-applied` or
  `rate-limited`), the questions and the errors the page displays. Each
  `FormQuestion` carries its verbatim label, kind, required flag, visible
  option texts and format rules. A plan is a list of `FillAction`s: `type`,
  `select-native`, `click` (a real click), `click-option` (the option with
  this exact visible text), `upload` and `check`.
- **Answers** (`answers.ts`, `resolveAnswers()`). An answer comes from the
  profile, answer memory or the chosen resume, or the question stays
  unanswered. Nothing is guessed or composed.
  - Identity questions (name, email, phone, links) match a profile key on the
    whole label. A key that spells the label wins over an alias: "City" is
    answered by `city`, never by a `location` that may hold more.
  - A saved answer is used only when its saved question equals the label
    after normalisation, or is the same question reworded: the topic's words
    are in the label, and the label and the saved question have the same
    meaningful words. The check runs both ways, so a word either side adds
    ("without sponsorship", "in the future") makes it a different question.
    Symbols that change the meaning are part of a word: `C++`, `C#`, `.NET`,
    `5+`, `<` and `>`. A near miss matches nothing.
  - A choice is made by option text, never by position. An answer that is not
    one of the options leaves the question unanswered.
  - Digits-only and number fields get plain digits only when the saved answer
    is plainly one number, including an unambiguous currency amount. An
    answer with a unit or a range (`2 weeks`, an hourly rate, `150-200`) is left
    out. An answer over `maxLength` is left out, never truncated.
  - Long free text and consents need an exact saved answer. A legal
    commitment (typed-name signature, NDA, non-compete, arbitration) is never
    given by the engine. Every consent given or declined is returned as a
    `ConsentRecord` with the verbatim text.
  - A saved negative to an experience question ("No", "None", "I have no X
    experience") is not used when the career graph contradicts it
    (`graphContradictsNegative()`, PANT-2012): the graph holds direct
    experience of a requirement the question names, or, in a free-text
    field, transferable experience the applicant can frame instead. The
    question goes to `needs-answer`. The graph never supplies an answer,
    and on a yes/no choice transferable experience leaves the owner's own
    "No" standing. A negative the owner gave through `answerNeeded()` for
    that requirement (its topic is in the requirement's `ownerAnswers`) is
    never contradicted: the owner is asked once, and that answer stands.
- **The run.** `runApplyItem()` goes through these steps and stops at the
  first that ends the attempt:
  1. `findDuplicate` reports a prior application: `duplicate`, nothing
     opened.
  2. No driver matches the URL: `skipped`.
  3. Open and snapshot. A page that is not a form maps to `closed`,
     `duplicate` (already applied), `rate-limited` or `needs-human`. The
     URL the page landed on is kept as `result.landedUrl`; when a board
     link redirected to another URL (the employer's ATS form, say),
     `findDuplicate(item, landedUrl)` is asked again with it before
     anything is filled, so an application to the same ATS job under
     another listing returns `duplicate`.
  4. Resolve answers. A required question with no answer calls
     `onNeedsAnswer` for each one and returns `needs-answer`. Nothing is
     filled.
  5. Perform the planned actions and snapshot again. Displayed errors return
     `failed`. So does any answered question that does not hold its answer
     when read back: a text field still empty or holding something else, a
     choice or checkbox not showing the answer. An action that did not throw
     proves nothing. (A file input cannot be read back. When the driver reads
     the attached file's name the page shows, it sets `FormQuestion.shownFile`
     and the upload must show as the chosen file's name, waiting
     `deps.settle` for it; otherwise the form's own errors cover a missing
     file.) Before reading back, a dialog the driver recognised as the
     platform's standard notice (`FormSnapshot.acknowledgement`) is clicked
     and recorded as a consent (`rule:<driver>:standard-acknowledgement`,
     with the notice's text); it must then close, at most three a round. A
     dialog the driver does not recognise is `human-verification`, so it is
     never accepted. If the fill revealed new questions, steps 4 and 5
     repeat for them, at most three rounds, so a required question that only
     appears later is answered or stops the run.
     When a driver reports an upload widget's state (`FormQuestion.uploadState`,
     PANT-3128), the engine then waits for every answered file question to
     read `uploaded`, re-reading the page every `deps.uploadWait.delayMs`
     (default 1 s). A widget that shows an upload error returns `failed`; one
     still not uploaded after `deps.uploadWait.timeoutMs` (default 60 s)
     returns `needs-human`, so a stuck upload never hangs the run.
  6. Ask `decideSubmit(item)`. Not allowed returns `filled` with the
     decision's reasons. This is where the caller applies the owner's submit
     policy (`evaluateAutoFire()`, see "Submit policy" above); the engine has
     no opinion of its own.
  7. Perform the submit action and snapshot again, waiting a short while for
     the page to change (`deps.settle`). A read that throws while the page
     is navigating is retried. A confirmation state returns `submitted` with
     the text observed. Human verification returns `needs-human`. Anything
     else returns `failed`.

  **Success is only an observed confirmation.** A submit that did not throw
  is not a success. `ApplyResult.submitAttempted` tells a `failed` or
  `needs-human` after the click (outcome unknown, check before retrying)
  from one before it. An exception from the driver or actuator returns
  `failed` with its message. The actuator is always closed (unless a
  challenge page was handed to a person through `deps.handOff`, below) and
  `onAttemptEnd` is called exactly once; if it throws, the result is still
  returned with a reason saying it could not be logged.
- **What a result holds.** An `ApplyResult` has the status, the reasons, the
  labels and sources of the answers used (`profile:<key>`, `answer:<topic>`,
  `resume:<id>`), the unanswered questions, the consents and the resume id.
  It never holds an answer value or anything from the browser session. Text
  that comes off the page (form errors, the confirmation, exception messages)
  has answer values, email addresses and phone numbers redacted, and the
  confirmation is cut to its heading or first sentence.
- **Greenhouse** (`drivers/greenhouse.ts`) matches `boards.greenhouse.io`
  and `job-boards.greenhouse.io` over http(s), and a URL with a `gh_jid`
  parameter unless its host is another ATS. It parses the page with
  `linkedom`. Its fixtures are hand-written to mirror the real markup, so
  **the selectors still need one confirmation against a live page**.
  - A `gh_jid` careers page usually embeds the form in a cross-origin
    iframe, which the page's HTML does not contain. The snapshot then throws
    "embedded Greenhouse form: open the iframe URL ... directly", so the
    caller can retry with that URL.
  - Human verification is checked before anything else. A page is a
    confirmation only when the form and every submit control are gone and
    the confirmation is visible.
  - A required control is never dropped. One with no label, or with neither
    an id nor a unique name, makes the snapshot throw.
  - Its dropdowns are react-select comboboxes. React ignores a synthetic
    value, so each is planned as a `click` on the control and then a
    `click-option` by visible text. The options are not in the HTML until the
    control is open, so a closed control has `options: undefined` and the
    engine checks the selected value after the fill.
  - An emailed security-code prompt after submit is `human-verification`
    (`security-code`), which the run reports as `needs-human`.
  - Field errors (IDs ending in `-error`, `.helper-text--error`, `[role=alert]`)
    are read with their field's label.
- **Ladders** (`drivers/ladders.ts`, PANT-1960) matches https
  `theladders.com` job and apply paths. On a posting page with no form, it
  returns `step: "posting"` and advances through the Apply button. Each
  step is read with Greenhouse's `readQuestions`:
  - resume upload
  - contact
  - employment
  - eligibility
  - voluntary self-identification
  - review

  A required question memory lacks therefore stops the run as
  `needs-answer` before anything on that step is filled. The submit control
  is planned only on the review step, through the engine's
  `decideSubmit`/`reviewErrors` path.
  - Ladders shows paid services on the same pages: resume writing, premium,
    "boost" and discounts. A control whose label, link target or container
    (`upsell`/`promo`/`offer`/`premium` classes) reads as an offer is never
    chosen as Apply, Next or Submit.
  - A marketing opt-in box is a declined consent.
  - A page that is only an offer makes the snapshot throw.
  - A resume whose extension the file input's `accept` does not list (the
    form takes `.docx`) fails in `plan()`, before anything is uploaded.
  - The review step must show exactly the chosen resume's file name.
  - Its markup is **not live-verified**: the fixtures under
    `drivers/__fixtures__/ladders/` are invented.
- **Indeed Apply and ZipRecruiter 1-Click** (`drivers/job-board-apply.ts`,
  PANT-1963). One spec-driven driver, `boardApplyDriver`, backs both.
  - It matches https board listing URLs (`jobBoardListing()`) and the
    board's apply-flow routes (Indeed `/indeedapply/`, ZipRecruiter
    `/apply`).
  - On a posting with no form, the board's own apply control advances
    (`step: "posting"`). ZipRecruiter's "1-Click Apply" is the posting's
    *submit* control, so the engine asks `decideSubmit` before that one
    click, exactly as for any other submit.
  - An "Apply on company site" posting throws, so the engine stops instead
    of following it off the board.
  - Each step is read with Greenhouse's `readQuestions`. A job-alert,
    partner-offer or marketing box is a declined consent.
  - `reviewErrors` blocks the submit in three cases:
    - no step reached a submit control;
    - the review step shows a resume other than the chosen one;
    - an opt-in is still ticked.
  - A posting that already reads "Applied" is `already-applied`, so it is
    never applied to again. An expired posting is `closed`.
  - Tests: `drivers/__tests__/job-board-apply.test.ts`. Evals: the
    `indeed` and `ziprecruiter` engine fixtures. ZipRecruiter's fixture is
    its own apply form; the field-less 1-Click path is covered by the unit
    tests.
- **Survey-tool forms: Fillout, Typeform and Tally**
  (`drivers/survey-forms.ts`, PANT-3128). One spec-driven reader,
  `createSurveyFormDriver(spec)`, backs `filloutDriver`, `typeformDriver`
  and `tallyDriver`. A spec names where the tool keeps its question blocks,
  titles, thank-you screen and upload widget.
  - It matches https form URLs (`*.fillout.com/t/<id>`,
    `(form.)typeform.com/to/<id>`, `tally.so/r|embed/<id>`) and, on another
    page, a single embed of one (`data-fillout-id`, `data-tf-widget` /
    `data-tf-live`, `data-tally-src`, or an iframe): `embeddedFormUrl` returns
    its URL and the engine opens the form itself.
  - Each screen's questions are read with their verbatim title (a tool's
    question number and key hints are `aria-hidden` and left out), kind,
    required flag and options. Custom `role="radio"` / `role="checkbox"`
    widgets and comboboxes are read as choices; each option is clicked
    through its own selector. A question the reader does not understand
    throws, so the engine stops.
  - Screens advance only with the form's own Next/OK/Continue/Start
    button. A Skip control is never planned, a required question without
    an answer stops the run as `needs-answer` before the form moves on, and
    the engine fails a screen whose step id does not change.
  - A file question carries the widget's `uploadState`; see step 5 of "The
    run". `reviewErrors` also blocks the submit while a required file is
    not shown as uploaded.
  - Submit goes through `decideSubmit` like every driver. Success is only
    the tool's thank-you screen; a closed notice is `closed`. A marketing or
    newsletter tick box is a declined consent.
  - A label that repeats on one screen (Fillout's "Full Name" under
    "Reference 1:" and "Reference 2:") is not the applicant's: it only
    matches a saved answer for the section-qualified label
    (`exactAnswerLabel`), never a profile field.
  - The selectors follow pages captured with the Playwright actuator from
    each tool's own public template forms
    (`drivers/__fixtures__/fillout|typeform|tally/`; each file's header
    names its source and how its state was produced). Tests:
    `drivers/__tests__/survey-forms.test.ts`. Evals: the `fillout`,
    `typeform`, `typeform-unanswered` and `tally` engine fixtures, built
    from the same captured screens.
- **BambooHR** (`drivers/bamboohr.ts`, #529). It matches
  `https://<company>.bamboohr.com/careers/<id>`.
  - The posting's "Apply for This Job" button advances to the form
    (`step: "posting"`). Native controls are read with Greenhouse's
    `readQuestions`.
  - BambooHR's dropdowns are custom widgets (a `role=combobox` toggle and a
    `role=listbox` of options). A generic select-all or value set picks
    every option or none, and the form then refuses to submit with no clear
    error. Each one is planned as a real click on the toggle and one click
    on the option with the wanted visible text. A field is a multiselect
    only when the widget says `aria-multiselectable="true"`; a single
    select given several values throws in `plan()`. The question id is the
    hidden input the widget posts.
  - A reCAPTCHA is a person's job: a challenge frame, a checkbox widget, or
    BambooHR's own "could not verify you are human" refusal after submit
    snapshots as `human-verification` (`recaptcha`). The engine hands the
    open page to the owner and never retries headless. The invisible badge
    is ignored.
  - Only BambooHR's own confirmation counts as success: a bamboohr.com page
    with no form or submit control and a visible "application was
    submitted" or "thank you for applying" message.
  - Tests: `drivers/__tests__/bamboohr.test.ts`. Eval: the `bamboohr`
    engine fixture (a No-before-Yes single-select in real Chromium).
  - Its markup is **not live-verified**: the fixtures under
    `drivers/__fixtures__/bamboohr/` are invented.
- **Eightfold** (`drivers/eightfold.ts`, #543). It matches a tenant
  careers page (`https://<tenant>.eightfold.ai/careers...`) or, on an
  employer's own domain, a page that loads Eightfold's app (from
  `eightfold.ai` or `vscdn.net`). Recognition is `matches()`'s job alone, so
  a page read without its scripts (a trimmed T3 preview) still snapshots.
  - The posting's "Apply" button advances to the form (`step: "posting"`).
    Fields are read with Greenhouse's `readQuestions`; the resume upload is
    read separately, with the name of the file the page shows as attached
    (`shownFile`).
  - Eightfold prefills the resume from an earlier application and holds a
    new upload until a candidate-privacy dialog is accepted. In a hidden tab
    the dialog does not render, and the run used to stall with no error.
    The dialog is accepted (`acknowledgement`) only when its whole text is
    the standard notice (`STANDARD_NOTICES`, any company name) and it has
    exactly one Accept button. Any other dialog is `human-verification`
    (`other`): the page is handed to the owner and nothing is accepted.
  - The replacement is confirmed twice: the engine waits for the upload to
    show as the chosen file, and `reviewErrors` refuses the submit while the
    page shows any other file, a prefilled one with no resume chosen, or a
    dialog still open. An upload still held (the dialog never appeared)
    ends `failed`, never submitted.
  - Only Eightfold's own confirmation counts as success: no form or submit
    control left and a visible "thank you for applying" or "application
    submitted" message.
  - Tests: `drivers/__tests__/eightfold.test.ts`. Eval: the `eightfold`
    engine fixture (a prefilled resume replaced through the notice in real
    Chromium).
  - Its markup and the notice wording are **not live-verified**: the
    fixtures under `drivers/__fixtures__/eightfold/` are invented. A live
    notice worded differently is handed to the owner, not accepted; add its
    wording to `STANDARD_NOTICES` once confirmed.
- **Adding a driver.** Implement `AtsDriver`, save a few pages of the ATS as
  HTML fixtures with invented applicant data, and test `snapshot()` and
  `plan()` against them and `runApplyItem()` through
  `createFixtureActuator()`. A built-in driver goes in
  `register-builtin.ts`. A private one calls `registerAtsDriver()` from the
  user layer and needs no core edit.

## Apply queue, result log, needs-answer and consent stores

Employer slots share a rolling cap across all priority levels. An explicit
policy or preset takes precedence over the optional `apply.defaultCompanyCap`
(`maxApplications`, `windowDays`). Without either, only a configured
`apply.companySlots.defaultMaxOpenPerCompany` limits concurrency. Agency
postings and unknown employers are exempt. Owner pins take precedence, then
configured levels in order, then fit, first seen and gig key. Unleveled roles
come last. Without levels the fit order is unchanged. An abandoned role
releases its slot immediately. Other stuck roles release after
`apply.stuckSlotHoldHours` (default 24) once no valid lease remains.

With `apply.pacing.dailyTarget`, claims and `reserve_apply_slots` count submissions and live slots on the owner’s local day under BEGIN IMMEDIATE. Optional `levelCeilings` limit each level. The ranked queue fills remaining slots from lower levels. Reopened and owner-cleared work bypasses the goal and level ceilings while respecting platform limits. Slots expire after 30 minutes. Submissions consume them, and blocked, needs-answer or abandoned work releases them. Recording a send always counts even without a slot. Submit policy caps remain independent.

With priority levels configured, claims compare `rankKey` descending by needs-check,
above or unknown pay floor, position, check pay (flagged pay first inside its
level), then pacing score. Ties keep the SQL drain order. `list_apply_batch`
marks such a gig with `order.pay: "check-pay"`. Without levels the existing optional numeric priority still applies.
Claims skip active holds, future retries, leased stuck work, employer caps and
slot holds before ranking. Exhausted platforms allow only eligible verification
checks. Roles without a position drain last within their floor band or wait under
`apply.unleveled = "hold"`. Claims also skip a row whose stored gig is no longer
`new` (reason `gig is <status>`) or whose listing is gone (`listing unavailable`).
The row itself is untouched, so setting the gig back to `new` makes it claimable
again. A row that needs a check on an earlier attempt is still handed out, and so
is one whose gig is not in the store. `reserve_apply_slots` refuses a closed gig
by key with the same reason (`limitType: "gig-closed"`), uses no place for it and
makes the same exception for a row that needs a check. The daily apply summary
counts closed rows that are still waiting as `closed`, not as `deferred`.
`list_apply_batch` previews the same selection without
leases, reservations or queue maintenance.

**What a batch says.** Each item has `order`: `place` (from 1), `levelId`,
`levelLabel` ("Pay not posted" for that position) and `pay` (`posted`,
`check-pay` or `not-posted`). The rank key and its score never leave the
process: the floor step and the score of posted pay would reveal a private
floor. Two configs that differ only in a floor give each gig the same fields apart
from `order.place`. The order itself can still hint at a floor: a gig of a higher
level behind one of a lower level is probably below it. `skippedSummary` counts every skipped row by reason, with employer
holds and future dates each under one name. `skipped` names at most 50 rows, and
rows of closed gigs are the first to be left out. Gigs in a level that the batch
`limit` left out are only counted, as "behind the batch limit".

**Started without an outcome.** A run can die between the send and
`record_application`. `startedWithoutOutcome()` (`store/apply-started.ts`) finds each
gig with a `started` browser report, no later report that ended the attempt and no application. Without a
live reservation it is no new work: the batch skips it with "started without an outcome: look for
proof of a send first" and its stuck `episodeId`, no claim takes it, and
`evaluateAutoFire()` refuses it on every route (`started-no-outcome`). `reserve_apply_slots`
gives it no slot either, so reserving first is no way past the hold, and the run that
holds a slot may send. With no daily target there are no slots, so for 30 minutes
after the first start `check_submit` only warns; a second `started` report does not extend that. Three things end the state: a recorded
application; a later `blocked`, `needs-answer` or `filled` report, since that attempt
stopped before its submit step (but `page-error`, `form-tool-failure` and `other` can
follow the click on submit, so they end it only with a checkpoint); or, for as long as the lease lasts, `owner-cleared` on the stuck
application by whoever looked and found no proof. A queue row with `needs_check` (an
automatic attempt that died) is still handed out to be checked: its batch item has
`check` with the same words. `check_submit` refuses it as an application in flight, adds
those words as a warning, and only the owner clears it, on the Apply page.

**Which build answers.** The batch carries
`core: { version, commit, configSchema, stale, restartStep? }`. `stale` follows
`isCurrentProcessStale()`: only the program that answers is judged, so an
unrelated old client does not stop a run. A check added now cannot run in a build
that predates it, so a reply without `core` means too old. The apply skill stops in
three cases: no `core`, `core.stale`, or a `core.configSchema` below the number the
skill names. When a client started from an old folder is the last program to start,
an up-to-date program calls itself stale; the skill then points to that client's setup.

`configSchema` is `CONFIG_SCHEMA_VERSION` (`config/schema.ts`). Version 2 adds `plugins` (PANT-3931). Version 7 adds `practice` (PANT-4336). Version 8 adds `cardea` (PANT-4785). Version 9 adds `twoForToday` (PANT-4817). Version 10 adds `urgentAlerts` (PANT-4904). Version 11 adds the `notify` delivery settings (PANT-4782). Version 1 is every
config key up to 2026-12-28. Raise it by one whenever a key is added, at any depth.
`config-schema-version.test.ts` fails on a key that
`config/__tests__/config-keys.json` does not list, and asks for the next number. When
two branches raise it, the second to merge takes the number after. A
removed key, a new limit or another allowed value does not raise it. Raise the number
in the skill only when a run needs the new setting. This is a notice to runs, not a
lock: strict sections still make an older build refuse a config with an unknown key,
and [outreach approval](outreach-approval.md#older-processes) keeps its own.

**A day from core.** `getLevelReadiness().cutover` judges one day in the owner's zone
by counts, with `minLiveRows` (default 10) and `minFromCore` (default 3):

| Count | Meaning |
|---|---|
| `liveLeveledRowsAtStart` | Open gigs in a level on the queue now, plus those handed out that day, each once. Closed gigs whose row still waits do not count. |
| `takenFromCore` | Applications sent that day whose gig has a `consumed` slot of that day. |
| `judgedFromCore` | Gigs reserved that day, reported `started` that day, and now `ignored` with a written reason and no application. Closing it released the slot at once (`setStatus()`). |
| `withSnapshot` | How many of `takenFromCore` have a snapshot. |

The day passes with enough live rows, at least one application from core, both
counts together at `minFromCore` or more, and a snapshot for each of those
applications. So a run is never pushed to send a weak application. It judges the day,
not one run: a later run that sent nothing still reads `passed` from an earlier one, so
a run reports its own number first. Read it on the day
itself: the waiting rows are those of now.

**Position.** `levelPosition()` (`apply/queue-ranking.ts`) says where a gig
stands: its level, the "pay not posted" position, or none. It is worked out from
the config each time and never stored. "Pay not posted" is not a level: it has no
id in `apply.priorityLevels`, and `submitPolicy.eligibleLevels` cannot name it. A
gig takes it when no level does, its best group tier is green, it is not a
title-only import, and it posts no pay or its cause is `hours-unknown` or
`not-comparable`. A gig the owner pinned to no level (`set_priority_level` with
null) does not take it. The position sits just before the last level, or after the
level when there is only one; `apply.payNotPostedBefore` names another level to
stand in front of, and must be a configured id. `apply.unleveled = "hold"` does not
hold a gig there. `list_apply_batch` marks it with `position: "pay-not-posted"`,
and `get_level_readiness` counts it as `payNotPosted`. Company slots do not use the
position yet: between roles at one employer, one in a level goes first. Older code rejects a config
with `apply.payNotPostedBefore`: remove it before a rollback.

**Eviction and return.** `rescoreAndPruneApplyQueue()` does not evict a gig in a
configured level for low fit or age. A red word in its title evicts it only when no
core title (in the title) and no keyword (in the title or description) of its own
groups matches (red that comes from a low score counts as low fit); otherwise the row stays with the note "kept: red title word, but a core
title or keyword also matches". A row that waits for a date keeps the note that
says why. A closed gig, a listing that is gone and pay below a private floor still
evict. "Pay not posted" protects from age only. `reviveEvictedApplyItems()`
puts a row evicted earlier back to `queued` when its gig is open, now has a position
and would not be evicted again (`queueEvictionReason()` decides both). It runs at
the end of `rescoreAndPruneApplyQueue()` and of a matching rules run. It touches
only rows whose note starts with "evicted before apply", never one the owner
skipped, and never a gig with an application on record, a row that needs a check or
another active row. The daily apply summary says how many came back.

**Queue filling.** `fillApplyQueue()` (`apply/queue-fill.ts`) puts open, available
gigs on the queue in the order the queue hands them out. `runRadar()` calls it after
the scan is recorded and inbox leads are handled, when `apply.queueFill.enabled` is
true and at least one source was recorded; `fill_apply_queue` calls it on request, as
a dry run by default. `queueFill` also takes `levels` (default all), `perRun` (default
twice `pacing.dailyTarget`, or 20) and `includePayNotPosted` (default true; naming
levels does not switch it off). A fill needs no research on file, as the run does that
before it applies, and it reserves and sends nothing.

Each open gig is added or counted under the first reason that holds:

| Reason | Meaning |
|---|---|
| `already-queued` | It has a queue row that `reviveEvictedApplyItems()` would not bring back. |
| `no-position` | It is in no level and not in the "pay not posted" position. |
| `level-not-chosen` | Its level is not in `queueFill.levels`, or `includePayNotPosted` is false. |
| `red-title` | Cleanup would evict it for a red title word. |
| `check-failed` | One of: no group in the config takes it, because its stored match is empty or names only deleted groups (a level set by hand counts only when a configured group would match it now); it is marked as a scam, by key or company; it is behind a paywall without an employer link; the owner rejected its draft; cleanup would evict it for another reason; or it was closed during the fill. |
| `already-applied` | Its draft is being sent or was sent, or `findDuplicateApplication()` finds an application, also on another board. A lower bound: the second case is checked down the order only until `perRun` gigs are free, and for gigs `topLeftOut` would name. |
| `limit` | `perRun` was reached. It gets its turn in a later fill. It is not yet checked for an application on another board, unless `topLeftOut` names it. |

`topLeftOut` names at most ten gigs, without figures: first those the owner put in a
level by hand that were left out as `check-failed` (not for a scam mark or a rejected
draft), then the best paid left out for `limit`, `level-not-chosen`, `red-title` or
`no-position`. Judging and the duplicate checks run outside the write lock, except
that evicted rows are tried out under it and rolled back, in a dry run too. The write transaction then judges the chosen gigs again with
the same function, so a gig that changed meanwhile is counted under its new reason
and not added. An application recorded meanwhile on another board's copy is caught by
the claim. Real fills are stored in
`queue_fill_runs`, and `get_level_readiness` shows the last one. A fill that fails
changes nothing, raises one issue and leaves the scan as it was; the next one that
works closes the issue.

Older code rejects a config with `apply.queueFill` or `turnGroup` on a level
(accepted, not read yet). To switch filling on: deploy, restart the dashboard, the
scheduler and every MCP client, look at a dry run, then set `enabled`. Before a
rollback: remove both keys, restart the clients, then deploy the older build.

Browser lanes reserve in that order before opening forms. The advisory
`check_submit.pacing` counts free slots after reservations. A live slot
can account for the last place. Check the reservation against the lane's
own grant before proceeding. See [Stuck applications](#stuck-applications)
for handoffs and [Rate limits](#rate-limits-srclibapplyqueuets-configapply)
for independent platform clocks.

Store tables plus two small modules in `src/lib/apply/` (PANT-1863,
PANT-1868, PANT-1864, PANT-1865, and the store half of PANT-1838). They are
the persistence under the apply loop: nothing here opens a browser or
decides whether an application is sent (that stays the owner's
`Config.submitPolicy`, above). Whatever applies, the engine or an agent,
claims work with `nextApplyItem()`, does it, and reports back with
`recordApplyResult()`.

Why they exist: a platform stops accepting applications after some number a
day, so the work has to sit in a queue that survives restarts and is
drained a day at a time; a run that dies mid-way must leave a record of
every posting it touched; the same role reaches the shortlist through
several channels and must be applied to once; a question nobody has a
confirmed answer for must reach the person verbatim; and every consent
ticked for the applicant must be on record.

The design goal that shapes most of the rules below: **no path may lead to
the same application being sent twice**, and none may silently drop a role
that was never applied to.

### Tables (`src/lib/store/schema.ts`)

| Table | One row is | Store module |
| --- | --- | --- |
| `apply_queue` | one gig on one platform waiting to be applied to (`UNIQUE(gig_key, platform)`), with its `state`, `attempts`, `not_before`, last result, a lease and claim token while running, and the sticky `needs_check` flag | `apply-queue.ts` |
| `apply_platform_holds` | a platform that said "no more for now", and until when | `apply-queue.ts` |
| `apply_attempts` | one try at a posting: inserted as `running` when it starts, updated once when it ends, never deleted | `apply-attempts.ts` |
| `needs_answer` + `needs_answer_gigs` | one unanswered form question, verbatim, linked to every posting that asked it | `needs-answer.ts` |
| `consent_log` | one consent given or declined for the applicant, wording verbatim; append-only (the module exports no update or delete) | `consent-log.ts` |

`apply_queue` copies `url`, `company`, `role`, `pay_top` and `has_draft` in
at enqueue, so a drain orders and dedupes without joining `gigs`, and a
posting can be queued whether or not a scan stored it. `gig_key` is
therefore not a foreign key on these tables. `pay_top` is always the posted
pay as a yearly figure (`effectiveAnnualPostedPay()`), whichever unit was posted.

`apply_attempts.answers_used` holds `{label, source}` pairs: which question
was answered and where the answer came from. `finishApplyAttempt()` rebuilds
each pair field by field, so an answer value passed along by mistake never
reaches the row. `submitted` is only accepted with the confirmation that
was observed; a form sent with nothing seen afterwards is `filled` or
`failed`, not a known submission.

These tables changed shape after they were first created. `CREATE TABLE IF
NOT EXISTS` never reshapes an existing table, so every column added later
(`apply_queue.claimed_at`, `claim_seq`, `duplicate_of`, `needs_check`;
`apply_attempts.claim_seq`, `outcome_unknown`; `needs_answer.scope`) is
also added by `ensureApplyQueueColumns()` in `db.ts`. A new column goes in
both places.

`withTransaction()` (`db.ts`) joins a transaction already open on the
connection, which is what lets the policy layer compose several store
calls into one unit. A joined call is not a savepoint: an error from it
must propagate out of the outermost call, or the inner call's partial
writes are committed.

### Queue states and the result mapping

An item is `queued`, `running` (claimed, under a lease), `done`, `parked`
(waiting on the person, or on another item) or `deferred` (held back by a
rate limit). `completeApplyItem()` maps an attempt's terminal status to the
item's next state (`queueStateForStatus()`):

| Attempt status | Queue state |
| --- | --- |
| `submitted`, `closed`, `skipped` | `done` |
| `duplicate` | `done`; or `parked` as `duplicate-pending` while the application it duplicates is still in flight (below) |
| `needs-answer`, `needs-human`, `blocked`, `filled` | `parked` |
| `failed` | `queued` again after a backoff (5 minutes times the attempt count), until the item has been claimed `maxAttempts` times (default 3, `Config.apply.maxAttempts`), then `parked` |
| `interrupted` (lease expired) | `queued` again, flagged `needsCheck` (sticky, below), until `maxAttempts`, then `parked` |
| `rate-limited` | `deferred` until `not_before`; the attempt is not counted against the item |

- **Drain order**. The daily scheduler peeks at each platform with budget
  left and drains one item from the best platform, then compares again.
  With levels configured, verification and pay-floor checks take precedence,
  then priority level and pacing score. Without levels, scoring remains
  opt-in. Ties within a platform use draft, pay and age. Each claim checks
  holds, eligibility and limits again in its transaction.
- **Idempotent enqueue.** `enqueueApplication()` on a `(gig_key, platform)`
  already present changes no state, in whatever state the item is. A repeat
  only carries over a draft that now exists or a pay figure, since those
  change the order.

### How a double submission is prevented

- **A claim is a lease, and only that claim can change the item.** A claim
  sets `lease_owner`, `lease_expires_at` (default 15 minutes) and a token,
  `claim_seq`, that is strictly increasing across every claim in the queue
  (`item.claimSeq`). Ownership is by that token, not by lane name: two
  unnamed lanes, or two processes sharing a name, are different claims.
  `startApplyAttempt()` records the item's current claim on the attempt
  (or the `claimSeq` passed to it, for a lane that may start its attempt
  late), and `recordApplyResult()` hands it to `completeApplyItem()`, which
  applies a result only to an item that is `running`, whose current claim
  is that token and, when a lane is named, whose lease that lane holds.
  Anything else is returned as `{ignored: true, reason}` and changes
  nothing: a stale lane's late `failed` cannot requeue an item another
  lane now holds, or one that is already `done`. `recordApplyResult()`
  also ignores a result whose attempt was already written off as
  `interrupted`, and still finishes the attempt row, so the log keeps what
  that lane saw. A lane whose work may outlast the lease calls
  `extendApplyLease(id, {lane, claimSeq})` as a heartbeat; when it returns
  null the lane has lost the item and must stop. Without `claimSeq` the
  heartbeat can only check the lane name.
- **`submitted` is the exception: it is applied whoever reports it, in any
  state.** A real submission is never lost. It is also final: an item
  `done` as `submitted` ignores every later result. The result log
  outranks the queue row: an item with a `submitted` attempt behind it
  that is not `done`/`submitted` (the lane logged the submission with
  `finishApplyAttempt()` and died before completing the item) is finished
  as submitted by `reconcileSubmittedApplyItems()`, which `nextApplyItem()`
  runs before every claim.
- **Crash recovery flags the item, and the flag is sticky.**
  `recoverStaleApplyItems()` returns a `running` item whose lease expired
  to `queued` with `last_status = 'interrupted'` (or parks it once its
  attempts are used up, so an item that kills its runner is not retried
  forever) and sets `needs_check`, exposed as `needsCheck: true`: the lane
  may have submitted before it died, so the next lane verifies no
  application exists (`findDuplicateApplication()`, then the site itself)
  before filling the form. The flag is its own column, not a reading of
  the last status, and it outlives every result that did not settle the
  question. It is cleared only by:
  - a `submitted` result;
  - a `duplicate` result that finishes the item (an application to the
    role is on record either way);
  - any result reported with `verifiedNotSent: true` (the lane looked at
    the site and found nothing had been sent);
  - the owner: `requeueApplyItem(id, {verifiedNotSent: true})` ("I checked,
    it was not sent") or `markApplyItemSent(id)` ("it was sent").

  `failed`, `rate-limited`, `needs-answer`, `needs-human` and `blocked`
  keep it, and so do `filled`, `closed` and `skipped` on their own: they
  say what this lane did, not what the dead one had done. That is the
  conservative choice. A `closed` posting whose earlier lane may have
  submitted stays flagged until someone says which it was. A requeue
  (`requeueAnswered()`, `requeueParked()`, plain `requeueApplyItem()`)
  keeps it too.

  While the flag is set the item (1) is handed out with `needsCheck:
  true`, (2) counts as in flight for the duplicate check in whatever state
  it is, so other copies of the role are parked behind it rather than
  handed out, and (3) counts against its platform's daily cap.
- **A blind submit sets the same flag.** A lane that used the submit
  control and saw no confirmation reports its result (`filled` or
  `failed`, never `submitted`) with `outcomeUnknown: true`.
  `recordApplyResult()` then sets `needs_check` whatever the status, even
  if the lane had lost the item, and marks the attempt, so the item is
  treated exactly like one whose lane died.
- **Dead attempts are written off.** `markInterruptedAttempts()` turns the
  `running` attempts a dead process left behind into `interrupted`,
  including attempts made outside the queue; an attempt that was only slow
  may still record its real result. `nextApplyItem()` does the recovery
  and this on every call.
- **One running row per gig.** The same gig may be queued on two platforms.
  A partial unique index (`apply_queue(gig_key) WHERE state = 'running'`)
  and the claim query make it impossible for both rows to run at once, and
  once one is submitted `findDuplicateApplication()` reports the other as a
  duplicate.
- **A known duplicate is never handed out.** `nextApplyItem()` runs
  `findDuplicateApplication()` on every item it claims. A match is logged
  as a `duplicate` attempt naming the earlier application and its channel,
  the item is finished (or parked, next point), and the next item is
  claimed instead; the result lists what was skipped in `duplicates`. This
  covers what the store knows. What only the site knows is why a
  `needsCheck` item still needs the site checked.
  The claim loop is bounded (`MAX_DUPLICATES_PER_CALL`, 100; past that the
  call returns `deferred` with `availableAt` now) and nothing it sets
  aside is claimable again within the call, so it ends whatever the data
  looks like.
- **A duplicate of something still in flight is not final.** Recording
  `duplicate` with `duplicateOf` naming a queue item that is running,
  waiting, `filled`, or flagged `needsCheck` parks this item as
  `duplicate-pending`. When that other item is submitted the parked one
  becomes a finished duplicate; when it ends any other way (failed for
  good, closed, blocked) with no flag on it, the parked one goes back to
  `queued`, so a role is not lost because its other copy never went
  through. Naming an item that had already ended without a submission
  sends this one back to `queued` after a 5 minute hold, never claimable
  at once. An item parked as `duplicate-pending` is never itself the
  match for another copy (the item it waits on stands in for it), so two
  copies cannot park each other.
- **How long `duplicate-pending` can wait.** Three cases:
  - The earlier copy sits `queued` or `deferred`, unflagged, on a platform
    nobody drains any more. `releaseStaleDuplicatePending()` (run by
    `nextApplyItem()`) releases the waiting item once that copy has not
    been touched for 7 days (`DUPLICATE_PENDING_STALE_MS`). Nothing was
    sent for the earlier copy, and if it is ever claimed after the released
    one was submitted, the duplicate check finishes it as a duplicate.
  - The earlier copy is `filled` and waiting to be sent. The waiting item
    stays parked with no time limit: the filled form can be sent at any
    moment. It ends when that copy is submitted, marked sent, or requeued
    and finished some other way.
  - The earlier copy is flagged `needsCheck` and parked or done. Same: no
    time limit, it waits for the owner (`markApplyItemSent()` or
    `requeueApplyItem(id, {verifiedNotSent: true})`).

  The last two are deliberate, and visible: `listApplyQueue({state:
  "parked"})` shows such items with `lastStatus: "duplicate-pending"` and
  `duplicateOf` naming what they wait on.
- **The owner's word.** `markApplyItemSent(id, {confirmation?})` is "I
  sent this one by hand" or "I checked, it went through": an item that is
  not running becomes `done`/`submitted`, its flag is cleared, the items
  parked behind it become finished duplicates, and a `submitted` attempt
  (lane `owner`, no driver, confirmation defaulting to "confirmed by the
  owner") goes into the result log, so it counts against the platform's
  cap. It does not write `applications`; the caller records that with
  `recordApplication()`.

### Ownership rules a lane must follow

- Pass the claimed item's `claimSeq` to `startApplyAttempt()` and
  `extendApplyLease()`. Without it only a named lane that holds the lease
  right now adopts the claim; any other attempt is logged with a token
  that matches no claim, and its result never changes the item.
- `startApplyAttempt()` throws when the item does not exist or is a
  different gig or platform.
- A lane that reports `interrupted` itself leaves the item flagged
  `needsCheck`, the same as a lane that died.
- `markApplyItemSent()` revokes the claim of any lane running the same gig
  on another platform: its next `extendApplyLease()` returns null. Call
  that right before sending.
- With the platform cap used up, a flagged item is handed out for
  checking only while its own unverified attempt is inside the cap's 24
  hours (that attempt is what used the slot).


- `requeueAnswered(needsAnswerId)` puts back the postings linked to an
  answered question, matched on gig and platform, that were parked as
  `needs-answer` and whose questions are all answered. A question that is
  still open blocks, and so does a dismissed one: it was never answered,
  so the form still cannot be completed. Items parked for any other reason
  (`filled`, `blocked`, `needs-human`) are never touched.
  `requeueParked(gigKeys)` applies the same rules by gig key.
- `requeueApplyItem(id)` is the deliberate manual retry of one item,
  whatever it was parked for. It refuses a running or submitted item. It
  keeps `needsCheck`; `requeueApplyItem(id, {verifiedNotSent: true})`
  clears it.

### Rate limits (`src/lib/apply/queue.ts`, `Config.apply`)

```json
"apply": { "rateLimits": { "linkedin-easy-apply": { "perDay": 40 } }, "maxAttempts": 3 }
```

`rateLimits` is keyed by platform id (`platformForUrl()` maps the known
applicant-tracking hosts to `greenhouse`, `lever`, `ashby`, `workable`,
`smartrecruiters`, `linkedin.com/jobs` to `linkedin-easy-apply`, and
anything else to its hostname). A config entry replaces the built-in
default for its platform (`DEFAULT_PLATFORM_RATE_LIMITS` in
`src/lib/apply/pacing.ts`: LinkedIn Easy Apply, 35 per UTC day with 3 held
in reserve); a platform with neither is uncapped; `perDay: 0` switches
a platform off. An entry may also set `reserveBuffer` (slots kept back from
automation, so the automated cap is `perDay - reserveBuffer`) and
`resetWindow` (`rolling-24h`, the default, or `utc-day` for a platform
whose limit resets at 00:00 UTC). This paces applications that are being
sent. It is separate from `submitPolicy.dailyCap`, which caps recorded
applications across all channels.

Two optional sections build on the cap (`src/lib/apply/pacing.ts`). Both
are off until configured; without them the claim order and the daily
drain are unchanged.

- **`apply.pacing`** spreads each platform's daily cap over several runs
  (`runsPerDay`, `slotTimes` in `profile.timezone`; default 4 runs at
  08:00, 11:00, 14:00 and 17:00). `computeSlotBudget()` gives each slot its
  share of the automated cap (`spreadAcrossRuns`), carrying an unused
  share into later slots (`carryoverUnused`), and `runDailyApply({paced:
  true})` drains no more than that (`drainApplyQueue({maxSubmitted})`,
  stop reason `slot-budget`). Each slot claims its own durable key
  (`YYYY-MM-DD#slot-N`), so a slot runs once. With `runAfterScan` (the
  default) the paced run follows each scan cycle, after stale-gig
  maintenance and auto-drafting; with `runAfterScan: false` the scheduler
  fires it at the slot times instead. A paced run first calls
  `rescoreAndPruneApplyQueue()`.
- **`apply.ranking`** replaces the claim order (`DRAIN_ORDER`, or the
  private pay floor) with `scoreQueueCandidate()`: a weighted mix of fit,
  posted pay (full marks at `payAnchorAnnual`) and freshness, with a
  decay after `staleDecayAfterDays`; a below-floor role still sinks and a
  `needsCheck` item still leads. It also turns on
  `rescoreAndPruneApplyQueue()` before a daily drain
  (`rescoreBeforeApply`): waiting items are re-tiered and re-banded
  against current criteria, and those that are closed, below the floor,
  red, out of band, under `minFitScore` or stale past `evictAfterDays`
  without a draft are parked as `skipped`. A gig in a level is spared some of
  these, and evicted rows can come back: see "Eviction and return" above. A row
  parked because its gig was closed is queued again when the gig reopens (#700).

- **No counter.** `remainingToday()` is the automated cap minus the
  applications sent on the platform in its window (the rolling 24 hours,
  or the current UTC day), read from the log
  (`platformSubmissionTimes()`), so the count cannot drift and frees up as
  submissions age out. The platform's own limit does not care how an
  application was sent, so one entry per gig is counted from any of: an
  attempt on the platform that ended `submitted`; an attempt that ended
  `interrupted` or was recorded with `outcomeUnknown`, for as long as
  nobody has verified that nothing was sent (its item is still flagged
  `needsCheck`, or was finished as `submitted` or `duplicate`); a recorded
  application whose `channel` is the platform id. Counting an application
  that may not exist costs a slot for a day; not counting one that does
  overshoots the platform's limit, so a lane that dies after sending uses
  its slot from the moment it is written off. The slot comes back when the
  item is reported with `verifiedNotSent`. That last mapping is exact string equality: an application
  recorded under another channel name (`manual`, `unknown`) cannot be
  attributed to a platform and is not counted, so record a hand-sent
  application with the platform id as its channel if it should count.
- **`nextApplyItem()`** recovers stale items, then returns `{item: null,
  reason}` with `deferred` (the platform is on hold, or everything waiting
  is held back), `cap-reached` (submitted, unverified and items other
  lanes hold have reached the cap; `availableAt` says when a slot frees),
  `in-flight` (what is waiting is being applied to on another platform) or
  `empty`, else the claimed item. With the cap used up it still hands out
  an item flagged `needsCheck`, and only such an item: checking it adds no
  application the cap has not already counted.
- **Daily tally.** `applyTally({byDay: true})` gives counts by UTC day,
  platform and status; the Applied page and the read-only MCP tool
  `get_apply_tally` show it. `submitted` counts each gig once a day across
  `apply_attempts` and `applications`, since an application sent in a
  browser or imported from a tracker has no attempt row (#463). One with
  no known send date (`date_known = 0`) is not counted.
  `submissionsOnDay()` is the same count for one day, and is what the
  Today strip, `/apply`, `/applied` and `get_apply_overview` show.
- **`recordApplyResult()`** finishes the attempt and completes the queue
  item in one transaction. On `rate-limited` it also calls
  `deferPlatform()`, which writes the platform's hold: nothing on that
  platform is claimable until the same time next day (24 hours on),
  including items enqueued after the limit was hit. The hold is recorded
  even when the reporting lane had lost its item; a rate limit is a fact
  about the platform. `clearPlatformHold()` lifts it early and also clears
  the `not_before` of the platform's rate-limited items, so they are
  claimable at once. `recordApplyResult()` does not write `applications`; the caller that observed the submission records
  that with `recordApplication()`.
- **Platform limits ledger** (`src/lib/store/platform-limits.ts`, table
  `platform_limit_observations`, PANT-3120). A record of the limits a
  platform states, as a person or an agent saw them in a browser. Only
  two feeders write it: `report_browser_apply` with `rate-limited` and a
  `noticeText` (a `hit`, feeder `browser-report`) and the MCP tool
  `record_platform_limit` (a `discovered` limit, feeder `agent-record`).
  `run_scan`, the scheduler, `src/lib/apply/runner.ts` and the sources
  never call `recordPlatformLimitObservation()` (a test greps for it), so
  a headless fetch can't become evidence. Every row keeps the notice's
  text, trimmed and capped at 1000 characters; it is third-party text and
  only ever leaves the store inside `thirdPartyText`. A value is never
  read out of the text. Bounds: a value is an integer from 1 to 1000, a
  `resetAt` falls after `foundAt` and at most 8 days later, and a hit needs
  an apply attempt on that platform in the hour before it. A row that
  fails a bound is still stored, as `rejected` with its reason, and raises
  a warning issue (`platform-limit:<platform>`). A row stops counting
  (`expired`, computed on read) 30 days after a `discovered` row was
  found, and for a hit at its `resetAt` (or after its window without
  one). `clear_platform_limit` marks a row `cleared` with a reason and
  time, and keeps it. `get_apply_overview` returns the newest valid
  day/week/month limit and hit per platform as `limits`. Only valid rows
  are read; rejected, cleared and expired rows never count.
- **Lower limit wins** (`effectivePlatformLimit()`, PANT-3121). The day
  budget starts from the config entry, or the built-in default when the
  owner set none (`source: "config"` or `"default"`). The newest valid
  `day` observation with a value replaces it only when it is lower
  (`source: "learned"`, with its `observationId`); a higher one is ignored
  and reported as `learnedHigherIgnored`. A learned value never raises the
  owner's setting. With no valid observations the result is exactly
  `resolvePlatformRateLimit()`, so turning the ledger off changes nothing.
  The newest valid `week` and `month` observations add their own budgets,
  counted over the last 7 and 30 days. `remainingToday()` is the smallest
  remainder of the three (0 while a hit closes the platform), and
  `get_apply_overview` returns the whole result per platform as
  `effectiveLimit`, with `dailyCap` its `effectivePerDay`.
  `platformDailyCap()` stays the config-only value.
- **Closed until reset.** A valid hit with a `resetAt` closes the
  platform until exactly that time (`setPlatformHold()`; a longer flat
  hold is shortened to it) and raises one warning issue naming the
  observation (dedupe `platform-limit-hit:<platform>:<resetAt>`, so a
  second report of the same hit raises nothing). The claim also honours
  an open hit recorded by `record_platform_limit` without a hold row, and
  `recordApplyResult()` with `rate-limited` holds until the open hit's
  reset. A hit without a valid reset keeps the flat one-day hold above.
  The ledger is fed only by a person or an agent in a browser, so a
  headless fetch never closes a platform.
- **One clock per limit** (design §10.4). Every refusal says which clock
  it was counted on:

  | Limit | Clock | Frees at |
  |---|---|---|
  | valid hit with `resetAt` | `platform-reset` | the hit's `resetAt` |
  | hold without an observation | `flat-24h` | 24 hours after the hit |
  | day budget, `utc-day` | `utc-day` | next 00:00 UTC |
  | day budget, `rolling-24h` | `rolling-24h` | 24 hours after the submission that frees the slot |
  | learned day value with a `resetAt` | `platform-reset` | the next occurrence of that time of day |
  | learned day value without one | the config/default window | as above |
  | week observation | `rolling-7d` | 7 days after the freeing submission |
  | month observation | `rolling-30d` | 30 days after the freeing submission |

- **Hold events** (`src/lib/store/apply-hold-events.ts`, table
  `apply_hold_events`). Each platform refusal in `nextApplyItem()` writes
  one row per limit (`platform-hit`, `platform-day`, `platform-week`,
  `platform-month`) with its clock, a reason code (`closed-until-reset`,
  `rate-limited-hold`, `cap-reached`, `automation-off`) and our own
  detail text. Rows dedupe on limit type, platform, gig and window
  start, so the many retries in one window write one row.
  `listHoldEvents({localDay, timezone})` reads a day's rows for the
  daily report. A failed write is logged and never blocks the claim.

### Cross-channel dedupe (`src/lib/apply/dedupe.ts`)

Two pure functions, biased on purpose: **when unsure, do not merge.** A
duplicate they miss is still caught by the same-gig checks and by the
site; a false duplicate silently drops a real role.

`companyRoleKey(company, role)` is the coarse key. Equal keys are
necessary for a duplicate, not sufficient. `sameCompanyRole(a, b)` is the
decision: the keys must be equal and what the key dropped must not
disagree.

- Both parts: lower case, Latin accents folded, punctuation and spacing
  collapsed. Words in any script are kept with their combining marks (in
  Devanagari, Thai or Arabic the vowels are marks; without them different
  words collapse to the same consonants), and so are the symbols inside a
  word, so `C++` and `C#` differ (`src/lib/store/text-key.ts`).
- Company: a leading "the", bracketed commentary ("(YC S21)", "(formerly
  ...)", a stock ticker) and the common trailing legal suffixes (Inc,
  Incorporated, LLC, LLP, LP, Corp, Corporation, Ltd, Limited, PLC, GmbH,
  Co, Company) are dropped, with the joining word "Co"/"Company" leaves
  dangling ("Eli Lilly and Company" is "Eli Lilly"). Everything else is
  part of the name: other bracketed text ("Example Group (UK)" and
  "Example Group (Canada)" are two employers), a single letter ("Vitamin E
  Inc" is not "Vitamin Inc"), and entity forms that are also ordinary
  words or names (AG, SA, AS, AB, SpA, NV, BV: "Glen Example Spa" is not
  "Glen Example"). `sameCompanyRole()` also keeps two names apart when
  both carry a legal suffix and the suffixes are of different families
  (Inc/LLC/LLP/LP/Corp; Ltd/PLC; GmbH): "Example GmbH" and "Example Inc"
  are different legal entities. A name with no suffix matches either.
- Role: only a trailer that is purely a work-arrangement marker is dropped
  from the key (remote, hybrid, on-site, contract, full-time, part-time, a
  gender tag such as "(m/f/d)"), together with a place that directly
  follows such a marker. "Staff Engineer (Remote, US)" and "Staff Engineer
  - Remote" are one role. `sameCompanyRole()` remembers what was dropped,
  in three groups: where the work is done (remote, hybrid, on-site), the
  kind of engagement (contract, full-time, part-time) and the place. A
  group only one posting states is no disagreement; one both state
  differently is. So "Account Executive (Remote - EMEA)" is not "(Remote -
  APAC)", "Product Designer (Contract)" is not "(Full-time)", "Support
  Engineer (Onsite)" is not "(Remote)", and all of them still match the
  bare title. The relation is therefore not transitive, which is why it is
  a comparison and not a key.
- Ledger notes (#807): a bracket a ledger or an agent wrote onto a title,
  "Head of Engineering (remote; pay unknown)" or "(Seattle or US remote,
  80% hands-on, pay unknown)", is dropped like a marker when every part of
  it (split on `;`, `,`, `|`, spaced dashes and slashes) is a pay note
  ("pay unknown", "$180k-$220k", "rate $150/hr"), a hands-on share ("80%
  hands-on"), a marker, or a short place with a remote/hybrid/on-site
  marker as its last word, or as its first word followed by a region or a
  joining word ("remote in Austin"), and at least one part is a pay or
  hands-on note. A pay word needs an amount or a qualifier ("unknown",
  "TBD", "not listed", ...), so "(Compensation)" and "(Rates)" are desks,
  not notes. "(Backend, pay unknown)", "(Remote Sensing, pay unknown)" and
  "(Remote Sensing)" are kept, and so is a bare city without a marker
  ("(Seattle, pay unknown)", on the safe side). `;` is also a trailer
  separator outside brackets. `splitLedgerNote()` takes such a note out of
  a title: `importApplications()` and record_application store the bare
  title on a new gig and keep the note in `raw.ledgerNote`, and `npm run
  apply:repair-titles [-- --apply]` (`repairLedgerNoteTitles()`, a dry run
  by default) does the same for applied-to gigs stored before.
- Everything else is kept: seniority ("Senior" and "Staff" are two roles),
  team ("(Backend)" and "(Frontend)"), territory ("- EMEA" and "- APAC",
  "VP Sales EMEA" and "VP Sales APAC"), any other trailer ("- Platform").
- With no company there is no key: a role title alone never identifies a
  duplicate.

Known limits, all on the safe side (a missed duplicate): a place is only
recognised from a short list of regions and countries, so "Staff Engineer,
Remote, Portugal" and "Staff Engineer - Remote" do not merge; "Example AG"
and "Example" do not merge; and a posting already applied to as the bare
title blocks every qualified variant of it ("Staff Engineer" blocks both
"Staff Engineer (Remote, EMEA)" and "(Remote, APAC)").

`findDuplicateApplication({gigKey, company, role, queueId, urls}, {now?,
windowDays?})` returns the earlier application, or null. `urls` are the
URLs the job was reached through (the queue item's, the gig's, the page
the form landed on); an application whose gig URL, `ats_url` or
`board_url` names the same job (`jobIdentities()` in `job-url.ts`: the
same ATS job id or the same listing) counts like one for this very gig
key, at any age and whatever the company is spelled. A finished
application under ANOTHER gig key only counts if it was sent within the
window (`DEFAULT_DUPLICATE_WINDOW_DAYS`, 180; an option of the call, not
config): a company that posts the role again half a year later is a new
opening. An application to this very gig key counts however old it is,
and so does anything still in flight. It checks, in order:

1. Recorded `applications` (joined to `gigs`) on any channel, including
   ones recorded by hand or imported: one for this very gig key always
   counts, one for another gig counts when `sameCompanyRole()` says so and
   it is inside the window.
2. The result log: an attempt on this gig key, on any platform, that ended
   `submitted`.
3. `apply_queue` items other than the caller's own row (`queueId`), for
   this gig key or a matching company and role: finished `submitted`
   (inside the window, for another gig key), or in flight: `running` under
   another lane, `filled` and waiting to be sent, or flagged `needsCheck`
   in any state. Of two lanes that started the same role at once, only the
   one that claimed later sees the other. An item parked as
   `duplicate-pending` is never the match.

The same-gig checks work without a company. The result names the earlier
application (`gigKey`, `channel`, `title`, `company`, `submittedAt`,
`inFlight`, `queueId`) so the person can be told what it was; the caller
records the attempt as `duplicate`, passing `duplicateOf: queueId` when the
match was in flight.

### One application per job (`job-url.ts`, `application-check.ts`)

`resolveJobUrl(url)` reads, from the URL alone (nothing is fetched), the
employer's ATS job a URL names: a direct Greenhouse, Lever, Ashby,
Workable, SmartRecruiters or Workday link, an employer page carrying the
ATS id (`gh_jid`, `ashby_jid`, `lever_jid`), or a board out-link that
wraps the ATS link in a query parameter (LinkedIn `/redir/redirect?url=`,
`redirect=`, `dest=`...; double-encoded targets too). It returns the ATS
job, the board listing URL, the channel and every identity to match on.
An opaque out-link (Indeed `/rc/clk?jk=`) resolves to the listing only.
`splitJobUrls()` picks the ATS URL and the board URL to record.

`checkPriorApplication({url, gigKey, company, title}, {now?, windowDays?})`
answers "have I applied to this already?" for a URL from any channel. It
reads every `applications` row, whoever wrote it (gigradar's submits,
`record_application`, tracker reconciliation, `import_applications`,
`npm run apply:import-log`), plus the result log and apply queue through
`findDuplicateApplication()`. Two matches count: **same job** (same ATS
job or listing, or the very gig) at any age, and **same employer and
normalised title** (`sameCompanyRole()`) within
`PRIOR_APPLICATION_WINDOW_DAYS` (90). It is advisory and reserves nothing.
Callers: MCP `check_submit` (given `url`), `npm run apply:check <url>`
(exit 2 when already applied), and `attemptSubmit()`, which refuses a
submit when an application under another gig key names the same job.

### Needs-answer inbox and consent log

A browser `needs-answer` report flags [stuck work](#stuck-applications)
immediately and releases the slot. The episode belongs to the gig even
when several gigs share the same answer. Open owner work pauses the stall
timer. Reopened and owner-cleared work still respects platform limits.

`raiseNeedsAnswer()` keys a question on `needsAnswerKey()`, which is built
from: the kind class (a choice question and a free-text one with the same
wording are two items); the question with case, punctuation, spacing and
required/optional markers ignored, words in any script and symbols inside
a word kept; and, for a choice question, the sorted option set. Wording is
otherwise untouched, so one answer is never assumed to cover a differently
worded question. `scope: "posting"` adds the gig to the key, for prompts
whose answer is specific to the posting ("Why do you want to work here?"):
those do not collapse across postings. The default, `"global"`, is one
item for every posting that asks.

The same question from another posting links that posting to the existing
item. Raising a question whose item is already `answered` reopens it
(`{reopened: true}`, status `open`, the earlier topic kept for reference):
a lane only raises what it could not fill, so the saved answer did not fit
this form, and the posting must not be requeued on the strength of it. A
`dismissed` item stays dismissed; the posting is linked either way. `resolveNeedsAnswer(id, {answerTopic})` records
which answer-memory topic settled it and returns the postings that were
waiting; it does not touch the queue (`requeueAnswered(id)` does). Saving
the answer itself is answer memory's job (`rememberAnswer()`).

`logConsent()` appends `{gigKey, platform, consentText, decision, source}`
with `decision` `given` or `declined` and `source` naming the saved answer
or config rule that decided it. `listConsents()` reads it back.

These stores are driven by the apply loop (next section), read by the
`/apply` and Applied pages, and exposed over MCP.

## Applications ledger (`src/lib/store/applications.ts`, `application-stages.ts`)

`applications` holds one row per application that was sent, whoever sent
it. It is the only thing submission metrics count, and each row carries
the application's stage.

- **One stage enum** (`APPLICATION_STAGES`): `applied`, `viewed`,
  `assessment`, `screen`, `interview`, `offer`, `rejected`, `withdrawn`,
  `expired`, `ghosted`. `gigStatusForStage()` and `outcomeForStage()` map a
  stage onto the older `GigStatus` / `OutcomeReason` pair, which stay as
  the gig list's own columns.
- **Every change is a history row.** `application_stage_history` is append
  only: application, from, to, `at`, `learned_from` (`tracker`, `mail`,
  `manual`, `apply-engine`, `import`, `scan`, `migration`) and an
  `evidence` reference (a tracker row URL, a mail id, the board's own
  label; never an answer or a secret). A row with `kind = 'event'` records
  something that did not move the stage ("resume downloaded"), once per
  application and event.
- **Writers.** `recordApplication()` writes the first row (nothing ->
  `applied`). `setApplicationStage()` moves a stage and sets the gig's
  status and outcome to match, in one transaction; an `ignored` gig keeps
  its status. `setStatus()` and `setOutcome()` move the stage of a gig that
  has an application when what they set implies a different one (pass
  `learnedFrom`/`evidence`; the default is `manual`), so a rejection set by
  the mail sweep, the dashboard or MCP is in the history too. A scan that
  stops finding an applied listing writes `expired`.
- **Import.** `importApplications(rows)` (MCP: `import_applications`)
  records applications made outside gigradar with no scan: a row needs
  `url`, `title`, `channel` and `submittedAt`, and may give `company`,
  `sourceId` + `externalId`, `resumeUsed`, `confirmation`, `stage` and
  `stageAt`. It is matched to a stored gig by `sourceId` + `externalId`,
  then by URL (`utm_*` parameters and fragments ignored), and otherwise
  stored through `ensureGig()` under the `import` source. One bad row
  rejects the batch; importing the same rows again changes nothing. A
  row may also give `atsUrl` and `boardUrl`; when it does not, they are
  derived from `url` (an out-link's wrapped ATS link becomes `atsUrl`).
  `npm run apply:import-log <file|->` imports a legacy TSV/CSV log the
  same way (header aliases such as `link`, `role`, `employer`, `applied`).
- **Ledger reconcile (#537).** `import_applications` and
  `apply:import-log` go through `reconcileApplicationLedger(rows)`, for a
  ledger file a bulk run wrote but never stored: each row is matched to an
  application on record by URL (any URL of the job, including the alias
  links `aliasUrls` stored on check_submit or record_application), then by
  company and role sent within `HISTORY_MATCH_WINDOW_DAYS`
  (`findRecordedApplication()`). A matched row, a near-duplicate included,
  is left as it is; a missing row goes through `importApplications()`, so
  it keeps its own date and `import` as where it was learned. Its gig is
  found as record_application finds one (#672, `matchLikeRecord`): the
  stored gig a row URL names, else the one open stored gig with the same
  employer and title (`findGigForApplication()`), so a job check_submit
  and record_application already filed under their own key is not filed a
  second time. A new gig goes under the configured source its board or ATS
  host maps to (`sources`, which `import_applications` reads from the raw
  config), and under `import` only when none does; `apply:import-log`
  reads no config, so its new gigs stay under `import`. Rows are taken in order, so a later row repeating an earlier
  missing one matches it. `dryRun` (`--dry-run`) lists every row as matched
  or missing inside a rolled-back savepoint and keeps nothing.
- **New gigs are assessed (PANT-3103).** `ensureGig()`, `gigForListing()`,
  `gigForApplicationUrls()`, `importApplications()`,
  `reconcileApplicationLedger()` and the tracker reconciler take an optional `assess(gig)`; when given, a gig they insert
  is stamped through `assessedGig()` with `assessGig()`'s tier, band, score
  and groups. The store reads no config: the MCP tools
  (`record_application`, `import_applications`, `import_tracker_rows`) pass
  `assessGig(gig, config)` built from the raw config
  (`src/mcp/tools/assess-option.ts`; an invalid config means no assess and
  the row is still recorded), and `syncTracker()` passes it from the config
  it was given. An existing gig is never re-judged here. The gig's
  `assessment` column says how it was judged: `full`, or `title-only` when
  it had no description, which `explainGate()` reports as a non-blocking
  `title-only` info rule with `TITLE_ONLY_ASSESSMENT_REASON`. Scans write
  the column too.
- **Job URLs.** Each row stores `channel`, `ats_url` (the employer's ATS
  job) and `board_url` (the listing it came through), written by
  `recordApplication()`, the apply loop, `attemptSubmit()`,
  `record_application` / `mark_draft_submitted` and imports. They are what
  `checkPriorApplication()` matches a later URL on.
- **Where it was found and where it was sent** (PANT-3110,
  `src/lib/accounts/application-tags.ts`). `channel` is free text and is
  never changed; three more columns read it into fixed vocabularies.
  `discovery_board` is a platform descriptor id or `unknown`.
  `apply_platforms` is a JSON array of `platformForUrl()` ids, entry hop
  first (`["talenthop","greenhouse"]`). `tags_provenance` says what they
  were read from: `recorded` (written with the application),
  `backfill-channel`, `backfill-url`, `backfill-source` or `unknown`.
  `recordApplication()` (and `importApplications()`, `record_application`,
  `import_applications`) stores the caller's `discoveryBoard` /
  `applyPlatforms` first, and otherwise what the pure
  `deriveApplicationTags(row, gig, {aliases})` reads: the channel
  (`tracker:<id>`, `applied-<x>`, `a>b`, `a/b`, hosts, any case), then
  the ATS or gig URL for the apply hop and the board or gig URL for the
  board, then the gig's source. Nothing known gives `unknown` and `[]`;
  the record is never refused for it. A retry fills the tags of a row
  that has none and never overwrites them. `ensureColumn()` adds the
  columns to an older database and leaves its rows NULL.
  `backfill_application_tags` (PANT-3111) previews counts by derived
  provenance by default. After owner review, `dryRun: false` fills only
  NULL tag fields in one transaction, skipping recorded and complete rows.
  It leaves the channel intact and returns counts only.
- **Retries keep evidence** (#501). Recording a gig that already has an
  application never replaces a known value: `confirmation`,
  `resume_used`, `answers_used`, `cover_letter_used`, `sent_from`, the
  URLs and the tailored resume are filled only where the stored value is
  NULL. A record with no time never makes an unknown date (`date_known =
  0`) known.
- **Submission precision** (#501). `submitted_precision` (`instant` or
  `day`) says how precise a known `submitted_at` is; `date_known` still
  says whether any date is known. A date-only `submittedAt`
  (`YYYY-MM-DD`, accepted by `record_application` and
  `import_applications`) is stored at the start of that day in
  `profile.timezone`, which the caller passes in (`timeZone`; UTC when
  none), with precision `day`; no time of day is invented. A later
  instant on the same local day upgrades it to `instant` with that time
  (moving the first history row as a newly known date does); an instant
  on another day leaves it, and so does any caller that passes no zone
  (the local day is unknown to it). The MCP tools, the CLIs and the web
  actions read the zone with `ownerTimeZone()`
  (`src/lib/config/owner-zone.ts`), which falls back to UTC rather than
  throw, so a broken `config.json` never refuses `record_application`;
  `syncTracker()`, the submit runner and the apply engine take it from
  their config. `countRecentApplications()` counts a
  `day` row whenever its local day overlaps the trailing 24 hours, so the
  daily cap can only err towards blocking a send. Rows from before the
  column read as `instant`.
- **Migration.** `ensureApplicationLedger()` (`db.ts`) adds the two columns
  to an older database and `backfillStageHistory()` writes the history of
  every application that has none: `applied` at its submission time, then
  the stage its gig's status and outcome imply. A mail decision on file
  dates that change; otherwise it is dated at the migration, because the
  store never held when it happened, and marked `migration`.
- **Platform chart** (`src/lib/metrics/platform-level-chart.ts`). Boards
  and the daily report accept `groupBy`. The default `applied-on` counts
  each distinct stored apply hop once. `found-on` counts one discovery
  board per application. The collapsed table counts each board and hop pair.
  A null tag falls back to the inferred platform and contributes once per
  application to the pre-tagging footnote. An empty hop list or explicit
  unknown stays Unknown. New daily snapshots retain discovery totals so
  toggling never has to reconstruct a closed day from live data.
- **Metrics** (`src/lib/metrics/metrics-calc.ts`, `/metrics`,
  `get_metrics`). Submissions per day and the run rate count
  `applications.submitted_at`. `computeSubmissionBreakdown()` splits them
  by channel, source and resume used; `computeStageCounts()` gives current
  stages and `computeStagesReached()` how many applications reached each
  stage in the range, from the history. `computeOutcomeCounts()` reads
  rejections and withdrawals from the history for recorded applications. A
  gig with an outcome and no application row (marked by hand before
  applications were recorded) still counts from its own status.

### Historical import and cohorts (`src/lib/history/`, `application-cohorts.ts`, PANT-2811)

`importApplicationHistory()` (`importers.ts`) brings in applications sent
before gigradar tracked them, from two places, and reports a diff:
`added`, `enriched`, `deduped`, `skippedNoise`, `unresolved`.

- **LinkedIn export.** `parseLinkedInApplicationsCsv()` reads a data
  export's `Jobs/Job Applications.csv` (Application Date, Contact Email,
  Company Name, Job Title, Job Url, Resume Name, Question And Answers).
  Rows are deduped inside the file by job id, then by company and title
  within 45 days; the resume and answers are kept as `resume_used` and
  `answers_used`.
- **Mail.** `classifyHistoryMail()` sorts a message into `receipt`,
  `rejection`, `reply`, `noise` or `other`. Platforms
  (`DEFAULT_MAIL_PLATFORMS`: LinkedIn, the ATSs, Wellfound, the fractional
  boards, ApplyBlast as a relay) and noise patterns (insurance, loans,
  surveys, welcome/onboarding mail; checked first) are options. The owner
  adds to both in `config.historyImport` (`mailPlatforms`: platform,
  domains, `relay`; `noisePatterns`: case-insensitive regular expressions),
  which `historyMailOptions()` merges, their platforms first. Only job URLs from an
  ATS or LinkedIn are kept; nothing else is made into a URL. A row with no
  URL or no title is reported `unresolved`, never stored. A rejection with
  no receipt is stored with `date_known = 0`, so the rolling rate limits
  (`countRecentApplications()`) do not count it. `sent_from` is the mailbox it came in.
- **Matching.** `findRecordedApplication()` matches a row to a stored
  application by job URL (url, `ats_url`, `board_url`), then by company
  and role within `HISTORY_MATCH_WINDOW_DAYS` (45) when exactly one
  application fits. A match is only enriched: `enrichApplication()` fills
  columns that are still NULL and returns the ones it filled, and gives an
  application stored with `date_known = 0` the date a later receipt or the
  export knows. A rejection that matches an open application moves it to
  `rejected` (not one at `offer`, `rejected` or `withdrawn`), so the ledger
  ends the same whichever history is imported first. New rows go
  through `importApplications()`, one savepoint each. The import runs in
  one transaction; `dryRun` rolls it back. Running it again adds nothing.
- **Cohorts.** `application_cohorts` holds estimated volume that has no
  per-application record (for example applications relayed through a
  service): key, label, platform, date range, verified relayed count,
  estimated min/max and evidence notes. They live only in this table and
  are never written to `applications`, so no metric or rate limit counts
  them.
- **Running it.** `runApplicationHistoryImport()` (`run.ts`) reads the
  files and the enabled Gmail mailboxes (`gmailSince`), and resolves the
  config only when it reads mail; it returns mailboxes by source id and
  address, nothing from the config. CLI: `npm run history:import --
  [--linkedin-csv <path>] [--gmail-since YYYY-MM-DD] [--mailbox <id>]...
  [--cohort <file.json>] [--dry-run] [--json]`. MCP:
  `import_application_history` and `list_application_cohorts`.

## Market Forensics (`src/lib/store/market-forensics.ts`, `src/mcp/tools/forensics.ts`)

An analytics-only report over the store: how often applications go
unanswered, which roles are reposted, and a ledger of scam and
market-weirdness incidents. It never gates applying: nothing in
`check_submit`, the apply loop or the queue reads it. The surface is four
MCP tools (`get_market_forensics`, `sync_repost_chains`,
`list_scam_incidents`, `record_scam_incident`); there is no page, `/api`
route or nav item.

- **Owner lists.** Which companies are platform harvesters, aggregators or
  staffing agencies is the owner's call, in `Config.marketForensics`
  (`platformHarvesters`, `aggregators`, `staffingAgencies`), empty by
  default; the core names no company. Entries match whole company names by
  `canonicalCompanyKey()` (case, punctuation and legal suffix aside), never
  substrings, so "Acme" does not label "Acme Life". A list entry counts
  as known; a platform seen only in `platform_harvest` incidents is shown
  as verified only when one of them is.
- **Repost chains** (`repost_chains`, `repost_chain_members`, rebuilt by
  `sync_repost_chains`). A chain is one role under the cross-channel
  dedupe key: gigs grouped by `companyRoleKey()` and split so members are
  pairwise `sameCompanyRole()`. One member per gig; a merged gig's
  `gig_aliases` URLs are not members. `same_board_repost_count` counts,
  per board, the listing ids beyond the first: copies of the role on two
  boards are not reposts. A chain is kept when it has a same-board repost,
  a same-id relist, an owner-listed harvester, or a manual member. The
  repeat-reposter ranking leaves out staffing agencies, whose one name
  covers many clients' roles.
- **Ghosting.** An application with no reply counts as ghosted from the day
  it is sent, including when the listing was pulled without a reply (stage
  `expired`). Replies are rejections and positive stages; withdrawn is
  neither. The headline is no response / all applications. Age bands
  (0-7, 8-14, 15-30, over 30 days) break the no-response count down by
  time since sending and never filter it; rows with `date_known = 0` are
  counted apart from the bands. Cohorts are disjoint and add up to all
  applications: same-id relist (applied, then the listing came back under
  the same id; with the count re-applied afterwards), same-id relist with
  an unknown application date, role under 2+ listing ids on one board,
  single posting. Every rate prints its numerator and denominator.
- **Pulls** are `platformPullRates()` from `metrics-calc.ts`, the numbers
  `/metrics` shows, so the two agree.
- **Incidents** (`scam_incidents`). `verified` defaults to 0 and can be set
  only with an `evidence_excerpt` or `url`, given or already stored.
  Re-recording an id fills in given fields and keeps the rest; a verified
  incident stays verified. No person's name or email address is stored: a
  sender is kept by domain.
- **Anonymized export** (`anonymize`, JSON and Markdown alike,
  `anonymizeReport()`) replaces company, platform and role names with
  labels and exports incidents as category counts only: no summaries,
  excerpts, URLs, domains, chain members or notes.

## Interview pipeline (`src/lib/apply/interview-rounds.ts`, `round-debrief.ts`, `round-prep.ts`)

An application that reaches a conversation has **rounds**. A round belongs
to one application (`interview_rounds.gig_key`; a gig with no recorded
application gets none) and holds its type (`ROUND_TYPES`: `recruiter`,
`hiring-manager`, `technical`, `panel`, `ai-recorded`, `other`), when, with
whom (`people`: name, email, title), a link, an outcome (`advanced`,
`rejected`, `cancelled`, `no-show`), the applicant's notes, the questions
asked (`interview_round_questions`) and its own prep packet.

- **Times are an instant plus a zone.** `starts_at` / `ends_at` are UTC
  ISO instants and `time_zone` is the IANA zone the round was scheduled
  in. A wall-clock time with no zone is refused, never assumed to be
  local (`zoned-time.ts` does the conversion with `Intl`, DST included).
  Every surface shows the time in the round's own zone.
- **One rule set, three surfaces.** `addRound()`, `updateRound()` and
  `ingestInvite()` are what the dashboard actions
  (`src/app/gigs/[key]/interview/round-actions.ts`), the MCP tools
  (`src/mcp/tools/interviews.ts`) and the mail sweep call. Storage is
  `src/lib/store/interview-rounds.ts`; the constants a client component
  may import live in `src/lib/store/round-types.ts`, which imports
  nothing.
- **A round moves the application's stage forward, never back.** A
  recruiter, AI/recorded or untyped round means at least `screen`; a
  hiring-manager, technical or panel round means `interview`; a round the
  company ended (`rejected`) closes an open application. The change goes
  through `setApplicationStage()`, so it is a history row with its source
  and evidence like any other. Only a round that has happened moves the
  stage forward (its time has passed, it is written up, or its outcome is
  `advanced`); a round still to come moves nothing until it is saved again
  after that. A cancelled or missed (`no-show`) round changes nothing.
- **Invites.** `parseCalendarInvite()` (`src/lib/inbox/interview-invite.ts`)
  reads the first event of an iCalendar text: UID, time and zone (`TZID`,
  a UTC time, or the calendar's `X-WR-TIMEZONE`; Outlook's Windows zone
  names are mapped), organizer and attendees minus the applicant, the
  meeting link, cancellation. `ingestInvite()` finds the round by UID, so
  a re-sent invite updates its round (moved time, new people, cancelled)
  instead of adding one. The Gmail sweep reads a mail's calendar part
  (`readCalendarInvite()` in `gmail-sweep.ts`, inline or fetched as an
  attachment) and `recordInboxMessages()` hands it to `ingestInvite()`
  for the application the mail was linked to. An interview mail with no
  invite creates one unscheduled round per thread (`mail-thread:<id>`)
  unless the application already has an open round. No time is ever read
  from prose, and a floating time with no zone stays unscheduled: what an
  invite does not state stays unset.
- **Debrief.** `recordDebrief()` stores how the round went, its outcome
  and the questions asked. A question recorded with the applicant's
  answer is also saved to answer memory (`rememberAnswer()`, category
  `interview`, topic `interview-<words of the question>` so it does not
  replace a written form answer on the same subject); a question with no
  answer stays on the round only, because answer memory holds answers.
- **Prep is per round.** `generateRoundPrep()` builds a packet for one
  round from the listing, the profile and resume, the round's type and
  people, and the earlier rounds of the same application.
  `carryForward()` assembles that last part in code from the store
  (notes, outcome, questions and answers of each earlier round that was
  not cancelled), passes it to the model as context and stores it on the
  packet as `carriedForward` verbatim, so what was said earlier is never
  the model's paraphrase. The packet lives on the round
  (`interview_rounds.prep`); the older per-gig `interview_prep` packet
  stays as the listing's own packet.
- **Pipeline.** `listPipeline()` returns every active conversation: an
  application at `screen`, `interview` or `offer`, or an open one with a
  round that has no outcome yet. `nextStepFor()` derives one next step
  and its date from the stage and rounds (attend the next round, write up
  a past one, set a time, respond to an offer, or wait on the company),
  and the applicant's own steps sort first. `/pipeline` and the
  `list_pipeline` tool show the same list.

- **Boards** uses `platformLevelChartModel()` on the existing application
  dimensions for seven local days ending on the selected day. Each dated
  application counts once overall and once per distinct platform. Missing
  platforms appear under Unknown at the end.
- **Application positioning** (`/metrics`) uses the submission cohort for
  role family, seniority and advertised pay breakdowns. Title patterns
  estimate role family and seniority. Reply rates include recorded
  rejections, and interview counts use stage history. The top three
  recognized role families are sorted by reply rate with their sample
  sizes and underlying applications.
- **Recurring screening blockers** use the all-time needs-answer history.
  Only reusable questions are ranked, including previously answered
  questions and applications stopped before submission. Each normalized
  question needs two or more distinct postings. The top five show linked
  postings and a possible gap to investigate.

## Status trackers (`src/lib/trackers/`)

A board's own "my applications" page is where a rejection or an invitation
usually shows first. A **`StatusTracker`** reads one such page; one shared
reconciler turns its rows into stage history. Adding a board is a tracker
plugin, never an edit to the reconciler, the MCP tool or the UI.

- **The contract** (`tracker.ts`), next to `Source`: `id`, `label`, `auth`,
  `listUrl`, `labels`, and optionally `fetchApplications(cfg)`,
  `parse(html)`, `extractorScript`, `normalizeRow(row)`, `pageUrls`,
  `sourceId` (the configured source whose session settings it reads;
  defaults to `id`) and `jobIdFromUrl(url)`. Reading is split from
  reconciling: a tracker reads (any of three ways, below) and never
  writes. A `TrackerRow` is what the page shows:
  `company`, `title`, `stageLabel` (verbatim), and when the row has them
  `updatedText`, `applicationUrl`, `jobUrl`, `jobId`, `appliedAt`,
  `signals`, `list`, `deadlineText`, `assessmentDomains` and `thread`. A tracker throws on a signed-out page (no silent
  zero) and lets a `VerificationChallengeError` through.
- **Registration.** `registerTracker()` / `getTracker()` /
  `listTrackers()`, the same shape as `registerSource()`. Built-ins are
  registered by `registerAllTrackers()` (`register-all.ts`). A private
  tracker calls `registerTracker()` from the user layer; `reconcile_statuses`,
  the daily sync and the sync menu all read `listTrackers()`.
- **Labels live with the tracker.** `labels` maps a label (lower case) to
  `{stage}` or `{event}`. An event records the fact and leaves the stage
  alone. A label that is not in the map is returned in `unknownLabels` and
  kept verbatim on the application as a `label: ...` event; the stage is
  not touched.
- **The reconciler** (`reconcile.ts`, `reconcileTrackerRows(tracker, rows)`)
  takes rows from anywhere and opens no browser. Per row, in one
  transaction:
  1. **Match across every source id.** First by identity: the board's job
     id (the `externalId` of one of the board's own gigs, or read out of
     any stored gig's URL by `jobIdFromUrl`), or the row's job or
     application URL (`listingIdentity()`). Next, try the external job ID
     on imported gigs. Then match by company and normalised
     title (`sameCompanyRole()`, the same comparison the apply queue
     dedupes with); when either side has no company, by title alone among
     the board's own gigs. Multiple fits at the same matching step are
     reported as `unmatched` (`ambiguous`) with all `candidateGigKeys`
     and the application waits for disambiguation. A source key that was merged or
     linked away (`gig_aliases`, see "Duplicate gigs" below) matches as
     the gig it now belongs to.
  2. **Record the application if there is none**, marked as found on the
     board: channel `tracker:<id>`, first history row learned from
     `tracker`. It goes on the stored gig when one matched, under whatever
     source, so no duplicate gig is made; only a row nothing matches gets a
     gig of its own (`ensureGig()`, keyed by job id, else the application
     path, else company + title). A row with no `appliedAt` is stored with
     `date_known = 0`: it is left out of per-day submission counts and of
     the rolling 24h count the daily cap reads, because nothing says when
     it was sent. What the row says is due (`deadlineText`, plus the
     hosts in `assessmentDomains`) is recorded here for every tracker by
     `recordTrackerDeadlines()` (`src/lib/trackers/deadlines.ts`): an
     assessment request and any labelled deadline. A row that cannot be
     placed still raises its assessment request, with no application.
  3. **Apply the label.** `shouldMoveStage()` decides whether the board's
     stage replaces the one on record: the board's `applied` never undoes
     anything, a weaker in-progress label never undoes a stronger one
     learned elsewhere, and `expired`/`ghosted` never replaces an explicit
     decision. The history row's evidence is the label and the row's URL.
  The result lists `moved`, `found`, `current`, `events`, `unmatched` and
  `unknownLabels`. Running the same rows twice changes nothing the second
  time.
- **Three ways in, one way through** (#302). A board that blocks an
  automated browser still has an owner who can open its applications page,
  so rows do not have to come from gigradar's own fetch:
  1. **Fetch.** `syncTracker(trackerId, config)` calls the tracker's
     `fetchApplications(cfg)` with its configured source. Callers:
     `reconcile_statuses` over MCP, `reconcileTrackerAction()` behind the
     sync menu, and the scheduler. A tracker with no `fetchApplications`
     is refused here with a pointer to the import, and the daily sync
     skips it.
  2. **Rows from another browser.** `extractorScript` is a JavaScript
     expression that returns the page's rows when evaluated in the board's
     applications page in any signed-in browser (an agent's, the
     owner's). `list_trackers` and `npm run trackers:import -- --tracker
     <id> --print-extractor` hand it out.
  3. **A saved page.** `parse(html)` reads the rows from a copy of the
     page.

  2 and 3 arrive through `importTrackerRows(trackerId, {rows | html,
  takenAt?})` (`import.ts`): the MCP tool `import_tracker_rows` and `npm
  run trackers:import -- --tracker <id> (--rows <file> | --html <file>)
  [--taken-at <ISO>]` (`-` reads standard input). It reads no config and
  opens no connection. Rows from outside are validated
  (`TrackerRowSchema`; unknown keys are dropped) and a saved page that
  yields no rows is refused, because a sign-in page looks the same; an
  empty list is said with `rows: []`. A board with several list pages is
  imported a page at a time.

  All three end in `applyTrackerRows()` (`reconcile.ts`): store the rows as
  a snapshot, reconcile, log the run in `tracker_runs` (counts only).
  `tracker.normalizeRow` (the job id an application URL implies) is applied
  by the reconciler, so it holds for every way in.
- **One page reader** (`extract.ts`). A tracker writes one function from a
  `Document` to rows; `pageExtractor()` makes `extractorScript` from its
  source text and `parse()` from running it over the saved page
  (linkedom), and the tracker's own fetch evaluates that same script in
  its page. The function is shipped as text, so it must stand alone: no
  imports, no module-level names. `snapshot-import.test.ts` runs every
  built-in tracker's script as text against a saved page and requires the
  same ledger from fetch, saved page and extractor rows.
- **Snapshots** (`tracker_snapshots`, `src/lib/store/tracker-snapshots.ts`).
  Every read is kept with the time the page was read (`takenAt`, which
  also dates the stage changes learned from it) and how it arrived
  (`fetch` / `import`), so stage history can be rebuilt by replaying
  `listTrackerSnapshots()` in order. A read identical to the tracker's
  previous one only moves that snapshot's `lastSeenAt`.
- **Attaching to a running browser.** With `settings.cdpUrl` on a
  tracker's source (the endpoint of a browser started with remote
  debugging, e.g. `http://127.0.0.1:9222`, or an `env:` reference),
  `withBrowserSession()` attaches over CDP instead of starting a browser:
  one tab in that browser's own signed-in profile, the same
  navigate-and-check (sign-in, verification challenge, allowed origin),
  then the tab is closed and gigradar disconnects. No stored session is
  read or written, `settings.sessionStatePath` is not needed, there is no
  retry tier behind it, and the endpoint never appears in a log line or an
  error.
- **Daily sync** (`src/scheduler/daily-trackers.ts`). A dedicated scheduler
  job syncs enabled board trackers on the first eligible tick of the local
  day. `tracker_sync_days` holds the claim across restarts. For browser
  trackers it tries CDP, then the configured saved session. A tracker
  that still cannot read its board appears in the daily summary with the
  page addresses, the reason and a snapshot import command: recorded as
  needs-sign-in when either way met a sign-in wall or a verification page
  (`SessionAuthError`, `VerificationChallengeError`), as needs-human when
  there was no browser to attach to and no saved session. Any other fetch
  error (the page changed shape) is recorded as failed, since a snapshot
  would not fix it. A tracker with `isConfigured` (LinkedIn's, whose
  source is enabled on most installs for search alone) joins the daily
  run and the tracker panel once that is true or a snapshot has been
  imported. See
  [Linux supervision](linux-supervision.md#keep-application-status-current)
  for browser and service setup.
- **Shipped trackers**: LinkedIn (below), GoFractional (`gofractional.ts`; each row
  carries its `Job ID #<8 chars>` as `jobId`, matched before company and
  title; see "GoFractional" below) and Wellfound
  (`wellfound.ts`; the number after the dash in an application href is the
  job listing id, which is matched before anything else).
- **Wellfound in full** (#290). The ongoing and archived lists load as
  they are scrolled: the fetch scrolls until three rounds in a row add
  nothing, collecting rows by application URL, and then checks what it
  read against the count on the list's tab when the tab carries one. A
  mismatch throws and nothing is reconciled; a saved page is held to the
  same count. Labels seen live: `Pending` (applied), `Status Updates
  Offsite` (an event: the company tracks status in its own system, the
  stage stays), `Accepted` (the company wants to talk: `screen`, never
  `offer`), `Not Accepted` (rejected), `Expired`.
- **LinkedIn** (`linkedin.ts`, #291). The job tracker at
  `/jobs-tracker/?stage=applied` and its interview, in-progress, saved and
  archived lists, ten cards a page behind a "Next" button. The unfinished
  list's address is `?stage=draft` (read signed in, 2026-12-05, #327); its
  tab reads "Draft" on its own page and "In Progress" on the others, and
  its list kind stays `in_progress`. The tabs are checkbox labels that
  ignore a scripted click, so each list is opened by its address. Every
  page is checked three ways before its rows count: the selected tab must
  be the list asked for (an address that falls back to the default list
  throws "requested the X list but LinkedIn showed the Y list"), the
  address arrived at must be the one asked for, and a page with the tabs
  over an empty body (no card, no "No matches") is a wrong address, never
  an empty list; `?stage=in_progress` answers that way. A saved page given
  to `importTrackerRows()` is held to the same checks. When the selected
  tab shows a count ("Applied · 14") and fewer rows were read, the read
  is a count gap (below). "Next" stays enabled after the last page and
  leads to an empty "No matches" page; `isPastTheEnd()` ends the list
  there. Cards are read by their
  `/jobs/view/<jobId>` link and their text, never by a class name. The
  tabs are read one after another and each page turn waits a reader's
  pace; a turn that lands on a checkpoint raises a
  `VerificationChallengeError` (needs a person, with the URL), one that
  lands on a sign-in page a sign-in error, and a "Next" that changes
  nothing an error, so a partial tab is never reconciled. Matching is on
  the job id, across sources. `Application viewed`, `Resume downloaded`
  and `No longer accepting applications` are events and move no stage;
  the interview tab moves the application to `interview`. "Applied 3d
  ago" becomes a date as of when the page was read (a month counts as 30
  days). LinkedIn is an `auth: "none"` source: the tracker needs
  `settings.cdpUrl` or `settings.sessionStatePath` on the `linkedin`
  source, or the pages imported from a signed-in browser.
- **GoFractional** (#292, #347). `/work` lists each application as a
  card: a title link (the public `/job/<slug>-<id>` page or the app's
  `/work/jobs/<id>`), "at <company>", a meta line `<company> · Job ID
  #<8 chars> · <rate> · <hours>`, a status badge and "Updated <when>".
  `readGoFractionalPage()` reads the cards by their links and text, never
  by a class name, into rows with `jobId`, `rate`, `hours`, `stageLabel`
  and `updatedText`; the older table layout still parses
  (`fixtures/gofractional-work.html`, beside `fixtures/gofractional-list.html`).
  The Job ID is the suffix of the public slug, so a row is matched to the
  scanned gig by id first (`jobIdFromGoFractionalUrl()`); a past job's
  company name is often anonymised, so a match by name would miss.
  "Past jobs (N)" sits behind a collapsed button, but its cards are
  usually already in the DOM: they are read without a click (`list:
  "past"`). Only when the section is collapsed and holds fewer cards than
  N does the fetch press the button and read again; a saved page or the
  page-side extractor in that state throws (a count gap, and
  `past-jobs-collapsed: ...` from the extractor) rather than returning the
  current jobs alone. `Not selected` is rejected; `Job closed` is
  `expired`; any other label is reported in `unknownLabels`. A
  verification challenge on `/work` is a `VerificationChallengeError`: if
  the fallbacks are exhausted, the daily sync records needs-sign-in and
  includes snapshot instructions.
- **Parse failed.** A page that shows job rows (job links or Job IDs) and
  yields no row is a layout the reader no longer knows, never an empty
  list. `TrackerParseFailed` (`count-gap.ts`, `pageUrl` and `jobRows`)
  becomes a `tracker_runs` row with outcome `parse-failed` and the page
  address in its error; nothing is reconciled. The import command prints
  "parse failed. <url> shows N job rows and none could be read", the daily
  summary says "Parse failed <tracker>: ..." and raises an error, and the
  tracker panel and sync menu say the page could not be read. The
  page-side extractor throws `parse-failed: <url> ...` for the same case.
- **Lists that are not applications.** A tracker's `lists` names lists by
  `TrackerRow.list`: `unfinished` rows (LinkedIn's in-progress tab) are
  returned in the result's `unfinished` and never recorded as applied;
  `not-applied` rows (its saved tab) are ignored. `importTrackerRows()`
  takes `list` to name the tab of a saved page; without it a LinkedIn card
  counts as an application only when it says "Applied ... ago".
- **Count gaps.** When a board states a total and the rows read are
  fewer, the tracker throws `TrackerCountGap` (`count-gap.ts`, `read` and
  `reported`): LinkedIn's tab count, Wellfound's list count, GoFractional's
  "Past jobs (N)". `syncTracker()` and `importTrackerRows()` turn it into
  `recordPartialTrackerRun()`: nothing is reconciled, the result and the
  `tracker_runs` row have outcome `partial` with `rows` and `reportedRows`,
  never `ok`. `importTrackerRows()` also takes `reportedRows` from the
  caller, for rows read by an agent's own browser. The daily summary says
  "Partial <tracker>: read R of N reported rows", `list_trackers` over
  MCP returns the run, and the tracker panel shows both numbers.
- **Where an ambiguous row is reported.** In the sync result
  (`unmatched[].candidateGigKeys`, returned by `reconcile_statuses` and
  `import_tracker_rows`), in the stored run summary (`ambiguous`, one key
  list per row; returned as `lastRun` by `list_trackers`), in the daily summary issue, and
  on the dashboard's tracker panel (`src/app/board-sync-status.tsx`),
  which offers the merge below for the candidates that still exist.
- **Duplicate gigs** (#327). Two stored gigs can be one posting seen
  through two sources. `gig_aliases` maps a source key that no longer has
  a row of its own (`alias_key`) to the gig that holds its record
  (`gig_key`), with the source id, external id and URL it came with;
  `resolveGigKey()` follows it.
  - **On ingest** (`linkDuplicateGig()` in `src/lib/store/gigs.ts`, inside
    the upsert transaction, only for a key not stored yet): a gig from
    another source with the same board job id (`boardListingId()`:
    LinkedIn's `/jobs/view/<id>`, GoFractional's `/job/...-<8 chars>`), or,
    failing that, with the same company and normalised title
    (`sameCompanyRole()`) *and an application already recorded*, is the
    same posting: an alias is written and no second gig. It links only
    when exactly one stored gig fits; a gig whose URL carries a different
    id on the same board is never a name match. The first source's
    metadata and delisting state are left alone.
  - **Merge** (`mergeGigs(keepKey, duplicateKey)` in
    `src/lib/store/gig-merges.ts`; the `mergeGigsAction` server action and
    the `merge_gigs` MCP tool). In one transaction every row keyed by the
    duplicate (application, stage history, drafts, deadlines, confirmation
    emails, interview prep and rounds, assessment requests, inbox
    follow-ups, queue rows and attempts, people, company and interaction
    links, and the rest of `TABLES`) moves to the kept gig, the duplicate
    gig row is deleted and its key becomes an alias. Where both hold a row
    only one can keep (one application, one active draft per gig), the
    kept gig's row stays and the later stage of the two applications
    wins; the other row is in the snapshot. A merge is refused while
    either gig has a submission running.
  - **Undo** (`undoGigMerge(id)`, `undoGigMergeAction`, `undo_gig_merge`).
    `gig_merges.snapshot` holds, per table, each changed row before and
    after. Undo puts the "before" rows back and removes the alias. It
    refuses when a row the merge touched has been edited since, or when a
    newer merge involving the gig has not been undone first, so it never
    overwrites later work.
- **A row with no title** is placed by its job id or link when one matches
  a stored gig; it is never matched by name and never given a gig of its
  own (reported as `unmatched`, `no-title`).
- **Message threads.** A `TrackerRow` may carry `thread: {lastInboundAt,
  replied}`; the reconciler stores it on the application
  (`last_inbound_message_at`, `replied_since_inbound`;
  `setApplicationThread()`, read back by `listApplicationLedger()`). Times
  only, never a message. No built-in page reader fills it yet.

### ATS candidate portals (`ats-portals.ts`, PANT-1962)

An applicant tracking system's own candidate account lists every
application sent through it, across employers. Two ship: **MyGreenhouse**
(`mygreenhouse`, one account for every Greenhouse employer) and **Workday**
(`workday`, a separate sign-in per employer tenant, all listed on one
account entry's `tenants`; read one tenant's "My
Applications" page at a time). Lever has no candidate portal, so there is
nothing to read.

- **Tracker contract.** Both set `kind: "ats-portal"`, `platform` (the
  accounts platform id; defaults to `id`) and `humanStep` (what the person
  does). They have `parse(html)`, a standalone `extractorScript`,
  `normalizeRow()` and `labels`, and **no** `fetchApplications`: rows come
  in by `import_tracker_rows` / `npm run trackers:import` from a page the
  person opened signed in. Each row gives employer (Workday: `og:site_name`,
  else the tenant), role, date applied (`appliedDateFrom()`) and status;
  `jobId` is the Greenhouse job id or `tenant:requisition` for Workday.
- **Matching** is the shared reconciler's: job id or job URL, then employer
  plus title. A row nothing matches becomes a gig under source id
  `ats-portal` (`ATS_PORTAL_SOURCE_ID`), keyed `ats-portal:<tracker>:<job id>`,
  and its application has channel `ats-portal:<tracker>`. A portal has no
  configured source; `syncTracker()` treats it as `{id: "ats-portal",
  enabled: true}`.
- **Daily sync.** A portal joins `runDailyTrackerSync()` only when an
  account on the accounts list has its platform (or lists its tracker id).
  It is then recorded as needs-human with the page address, `humanStep`
  and the import command.
- **Emailed one-time codes.** A page asking for an emailed code (or a
  plain sign-in page) makes `parse()` throw `PortalSignInRequired`
  (`portalSignInState()`), which says to type the code into the browser
  yourself. Nothing asks for, stores or forwards a code; the account's
  sign-in method `email-code` is a label only.
- The signed-in layouts were not seen live; the fixtures under
  `src/lib/trackers/__tests__/fixtures/` (`mygreenhouse-*.html`,
  `workday-user-home.html`) are hand-written and anonymised.

### Loading a private tracker

Keep the adapter in user storage. In its module, import `registerTracker`
from `src/lib/trackers/tracker.ts` in the running gigradar checkout and
call it with the adapter. Add a source config with the tracker's `sourceId`
(or `id` if omitted) and enable the source for daily sync. From the gigradar
checkout, preload the private module when starting each process that uses it:

```sh
node --experimental-sqlite --import tsx --import file:///absolute/path/private-tracker.mts src/scheduler/index.ts
node --experimental-sqlite --import tsx --import file:///absolute/path/private-tracker.mts src/mcp/server.ts
```

A custom host can import the adapter before starting the scheduler or serving
MCP. Registration lives in the process that loads the adapter.

## Mail connections (`src/lib/inbox/mailboxes.ts`, PANT-1890)

Replies to applications are read from the owner's mailboxes. A mailbox is a
`sources` row, so each has its own id, credentials and health.

- **One Google grant, shared with the google-workspace MCP (#490).** The
  scope set lives in `src/lib/auth/oauth-providers/gmail.ts`
  (`gmailScopesFor`, `missingGmailScopes`). Settings shows each Gmail
  mailbox's granted scope names (`gmailGrantOverview` in
  `mailbox-setup.ts`; never tokens) and a Re-grant button when scopes are
  missing. `scripts/google-workspace-mcp.ts` (`npm run
  mcp:google-workspace`, pure parts in `src/lib/auth/google-workspace-mcp.ts`)
  starts `uvx workspace-mcp` with the same client, resolved into the
  child's environment only, and `--permissions` matching the grant. It
  hands the stored sign-in to the MCP through a 0700 temp dir that is
  removed when the MCP exits (and swept on the next start if the launcher
  died): the one copy of a token outside gigradar's token store.
  `gmail.compose`/`gmail.modify` can also send through the API, so "no
  send" rests on the launcher leaving out send tools and on
  `guard/send_guard.py`. Scheduling sends keep their own `gmail-send`
  grant.

- **Two kinds.** `kind: "gmail-digest"` reads Gmail with a per-source OAuth
  token (`gmail.readonly`, `gmail.compose` and `calendar.readonly`,
  plus `gmail.modify` for a mailbox with receipt filing on; never
  `gmail.send`, #490); every Gmail row shares one OAuth client
  (`env:GMAIL_OAUTH_CLIENT_ID` / `env:GMAIL_OAUTH_CLIENT_SECRET`).
  `kind: "imap-mailbox"` reads any provider over IMAP with TLS
  (`imapHost`, `imapPort`, `imapUser`, and `imapPassword` as an
  `env:IMAP_PASSWORD_<ID>` reference). The IMAP client
  (`imap-client.ts`, MIME parsing in `mime.ts`) is hand-written over
  `node:tls` and reads `INBOX` read-only (`EXAMINE`); the read never
  changes a message. Only receipt filing (below), when its owner turned
  it on, opens a mailbox for changes. An IMAP mailbox is not a gig source:
  it has no adapter and the scan skips it.
- **One sweep for both.** `sweepMailbox()` reads one mailbox
  (`gmail-sweep.ts` or `imap-sweep.ts`) and hands the messages to the same
  `recordInboxMessages()`. Callers loop over the enabled mailboxes; one
  failing does not stop the others.
- **Incremental reads (#463).** `mailbox_cursors` holds, per mailbox and
  pass, how far mail was last read completely. A Gmail sweep reads from
  there, 3 to 30 days back (`mailWindowDays()`), and only that read decides
  success; older history is then read once with the time left, resuming on
  the next sweep. The digest source keeps its own cursor and each email's
  extracted listings (`digest_listings`), so an email costs one LLM call
  ever. It stops itself at 50 seconds, before the runner's 60-second
  deadline, and hands over what it read as a `PartialSourceFetchError`.
  Both read a few emails at a time (`mapLimited()`).
- **Health.** Each read writes a `mailbox_runs` row (outcome, the
  mailbox's address, message count, error text with no secret in it).
  `mailCoverage(sources)` turns the latest runs into a `MailboxStatus` per
  mailbox: `connected`, `needs-sign-in`, `failing` or `not-checked`.
- **Daily job** (`src/scheduler/daily-mail.ts`). The scheduler sweeps every
  connected mailbox once a day, claimed in `mail_sweep_days` so two
  processes do not both run it. An expired or revoked grant (`isSignInError()`:
  a missing Gmail token, a 400/401 from Google, an IMAP login refusal) raises an issue with source
  `mailbox`, which the daily brief lists as a sign-in to do; the next
  successful read resolves it. The job reads config and never saves it.
- **Setup** (`/config/mail`, `src/app/config/mail-client.tsx`,
  `mail-actions.ts`, `mailbox-setup.ts`). The page lists the mailboxes
  with their state and walks through adding one: the OAuth client steps
  with the exact redirect URI for the port the server is running on
  (`redirectUriFor()`), or the IMAP fields. Secrets typed there go to
  `.env` through `setEnvVar()`; `config.json` gets the `env:` reference
  and no action returns a secret. `verifyMailbox()` proves the connection
  with one read and records it as a `mailbox_runs` row.
- **Which address an application went out from.** `applications.sent_from`
  is filled by `sentFromAddress()` (`src/lib/apply/sent-from.ts`): the
  source's `settings.accountEmail` (the address a board account is
  registered to) when set, else `applyProfile.email`. The engine's submit
  paths, a tracker-found application and a mail confirmation (the mailbox
  it arrived in) record it; MCP `record_application` takes an optional
  `sentFrom`. An application marked sent by hand has none.
- **What is not being read.** `mailCoverage()` reports `outcomesUnread`
  (applications exist and no mailbox is connected) and `unreadAddresses`
  (applications sent from an address no connected mailbox receives mail
  for). `mailCoverageNotices()` words both; the dashboard
  (`src/app/mail-coverage-notice.tsx`) and `/config/mail` show them. A
  reply to an address gigradar cannot read is only detectable this way:
  from the address the application went out from.

### Receipt filing (`src/lib/inbox/receipt-filing.ts`, PANT-1891)

Automatic "application received" mail can be moved out of an inbox and
under a label, so the mail that needs a person is not buried. It is a
per-mailbox setting and off unless the owner turns it on.

- **Settings**, on the mailbox's source row: `fileReceipts: true` turns it
  on, `fileReceiptsDryRun: true` makes it list what would move and change
  nothing, `receiptLabel` names the Gmail label or IMAP folder (default
  "Application receipts"). `receiptFilingSettings()` reads them; none is a
  secret.
- **What counts as a receipt** (`receipts.ts`, `classifyReceipt()`). The
  bar is high because a mistake costs more one way than the other: a
  receipt left in the inbox costs a glance, a request filed away can cost
  the job. A message is a receipt only when both existing mail readers
  call it a confirmation, the sender or text marks it as automatic, and
  nothing in it declines, offers, invites, schedules, asks for something,
  asks a question, sets a date, replies in a thread or carries a calendar
  invite. Any one doubt keeps it in the inbox. The verdict is stored when
  the sweep reads the message (`inbox_followups.receipt`), so mail text is
  never read again to decide a move.
- **What may move.** `listReceiptCandidates()` offers only messages with
  that verdict that are matched to a gig with an application on file and
  were not already moved, put back or given up on. Rejections, interview
  and assessment requests, unmatched mail and anything below the bar are
  never candidates.
- **The move.** `sweepMailbox()` calls `fileReceipts()` after a read that
  worked. Gmail: find or create the label, then one `messages.modify`
  (add the label, remove `INBOX`). IMAP: create the folder if missing,
  check the message is still the one that was read (same `UIDVALIDITY`,
  and a `Message-ID` to find it by later), then `UID MOVE`, or copy, mark
  deleted and `UID EXPUNGE` on a server with `UIDPLUS` only. A server with
  neither moves nothing. Nothing is ever deleted from the mailbox.
- **Scope only when on.** `gmailProviderFor(source)` adds
  `gmail.modify` to the default grant only for a mailbox where
  `movesMail()` holds (filing on and not a dry run). A mailbox switched on
  after it was connected has no `gmail.modify`: filing checks the stored scope first, moves nothing and
  says to connect the mailbox to Google again. A dry run contacts no mail
  server.
- **The log** (`mail_moves`, `src/lib/store/mail-moves.ts`). One row per
  message: the mailbox, the message id the mailbox knows it by, the
  application's gig key, the label, and a state (`moved`, `undone`,
  `would-move`, `failed`, `kept`). It holds no mail text. A message that
  failed five times is left alone; a mailbox-wide failure (no permission,
  unreachable) does not count against a message.
- **Undo** (`undoMailMove()`; from the raw row, `undoMailboxMove()` in
  `mailbox-setup.ts`). Gmail: add `INBOX` back and remove the label. IMAP:
  find the message in the folder by `Message-ID` and move it to `INBOX`.
  A message that was put back is never filed again, including an IMAP one
  that returns under a new UID.
- **Where it shows.** `/config/mail` has the switch, label and dry run on
  each mailbox and the **Filed receipts** list with an Undo per move
  (`receipt-filing-client.tsx`, `saveReceiptFilingAction`,
  `undoMailMoveAction`); the dashboard links to it when receipts are
  filed. No error shown or stored repeats a mail server's words or a
  credential.

### Unified inbox (`src/lib/store/unified-inbox.ts`, PANT-3193)

One queue for email and every portal's messages, project invites and
status changes (epic PANT-3183). The dashboard's `/inbox`, the MCP tools
and the Daily Brief read it; nothing in it sends.

- **Platform inbox adapters** (`src/lib/inbox/platform-adapter.ts`). A
  `PlatformInboxAdapter` is `{ platformId, fetchInbox(ctx) }`: given a
  signed-in `page` or a `storageState` and an optional cursor, it returns
  `{ threads, invites, nextCursor?, authState }`, where `authState` is
  `ok`, `expired` or `challenge`. It is read-only by contract: it opens
  and reads pages and never sends, clicks submit, accepts or declines an
  invite, or edits a profile. `registerPlatformInboxAdapter()` refuses an
  adapter that carries any method besides `fetchInbox`. Adapters come
  built in or from the user layer.
- **Portal reads** (`src/lib/inbox/portal-adapters.ts`, #604). Call
  `fetchPortalInbox(platformId, ctx)` for built-ins, registered overrides
  and the generic fallback. Supply the account ID and scoped storage state
  for a sweep. A supplied tab reads only the current list. LinkedIn requires
  storage state and a dedicated context in real Chrome. The process reserves
  six hours between LinkedIn reads and fifteen minutes elsewhere, with up to
  20% additional jitter. Defer `InboxRateLimit` until `retryAt` (epoch ms).
  Persist scheduling across process restarts in the caller.
  Treat `handoff` as incomplete coverage. Pass `onHandoff` to open the
  requested visible browser or surface the returned request to the owner.
  List previews never open threads. Signed-in selectors and addresses remain
  tentative until the platform descriptor records live verification.
- **Daily sweep** (PANT-3199). The daily mail job also checks stored
  platform sessions, even without a mailbox. Two workers share the inbox
  adapter registry. A local-day claim in `platform_inbox_runs` prevents
  duplicate reads and preserves cooldowns across restarts. Deferred reads
  resume on the first eligible minute. Expired or challenged sessions use
  the session health alerts. The daily report records counts and outcomes,
  including incomplete reads that need a browser handoff. The MCP brief
  and 9 a.m. follow-up notification use live needs-action threads in the
  same category, urgency and recency order as the dashboard.
- **Types** (`src/lib/types.ts`): `UnifiedInboxThread`,
  `UnifiedInboxMessage` and `PlatformInvite`. A thread carries its
  source (`email` or a platform id), the account, the external thread id,
  the sender, a category (direct message, project invite,
  interview/scheduling, status update, board listing, FYI), an urgency,
  unread, a deep link, and an optional gig key, application id and person
  id. Its triage state (needs action, waiting, snoozed, done) is the
  owner's and lives in the store.
- **Tables.** `unified_inbox_threads` is keyed (source, account, external
  thread id). `unified_inbox_messages` is keyed (source, account,
  external thread id, external message id), so sweeping the same portal
  again adds nothing. `platform_inbox_cursors` holds the cursor and the
  last auth state per platform and account; a read whose session expired
  or met a challenge keeps the previous cursor. An invite is stored as a
  `project-invite` thread keyed `invite:<id>`.
- **Triage across sweeps.** A new thread starts in `needs-action` when it
  is actionable (message, invite, interview) and its last message is
  inbound, and in `waiting` otherwise. A sweep never changes the owner's
  triage, with one exception: a thread marked done goes back to the queue
  when a message from the other side arrives that is newer than any seen
  before. A snooze that has passed reads as `needs-action`.
- **Email.** After every mail sweep `recordInboxMessages()` calls
  `projectMailOutcomes()`, which reads what the sweep already decided in
  `inbox_followups` (interviews, assessments, offers, rejections,
  closures, confirmations, mail waiting on the owner) and writes one
  `source: 'email'` thread per mail thread. It changes nothing the sweep
  decided, and a failure there does not fail the sweep. Pitches, scams,
  sent and unclassified mail are not projected.
- **Notification dedupe** (`src/lib/inbox/platform-dedupe.ts`, pure). A
  notification email is linked to the portal thread it announces
  (`notification_of`) and shown inside that thread, not as a second item.
  It is linked when one of its links (through click-tracking redirects)
  points at the thread's page or carries the thread id on the platform's
  domain. Without such a link, it is linked when its sender is on the
  platform's domain, it arrived within 48 hours of a message in the
  thread, and its subject names the thread's subject or sender. When two
  threads fit, nothing is linked. Platform domains come from the
  platform descriptor's `home`.
- **Secrets.** No cookie, token or storageState value is written to these
  tables or returned by the store. Only the listed fields are stored,
  never an adapter's raw result. Deep links lose user info and
  credential-bearing query parameters and fragments. Email links are kept
  as origin + path only. Text that carries a JWT or a value from the
  session the adapter read with is replaced by `[redacted]`, and a thread
  id that carries such a value is refused. A cursor that looks like a
  credential is not kept.

## Accounts registry (`src/lib/accounts/`, PANT-1941)

The user-layer `accounts` section of `config.json` lists every board,
network and public profile the owner keeps an account on: a platform id,
the public profile and edit addresses, programs joined (free text with an
optional date), the linked source and tracker ids, and the sign-in method.
The sign-in method is a reference only (`password`, `google`, `sso`, …,
an optional note, and an optional `credentialRef` that must be a
reference: `env:VAR_NAME`, or a secrets-broker `pantheon:<tag selector>`
such as `pantheon:provider=example-board,kind=password` (the shape the
Pantheon secrets facade resolves); `AccountConfigSchema` rejects anything
else, and saveConfig()'s raw-secret guard lets a broker reference through
in `credentialRef` only, since nothing else resolves one).
The section is optional; ids are unique.

- **Platform descriptors** (`platforms.ts`, client-safe): the shipped
  boards and LinkedIn, each with its source and tracker ids, public profile
  pattern, profile, program and notification pages, and sign-in page. An
  address gigradar does not already drive (a tracker's applications page)
  or that was not checked live is `confirmed: false` and shown as a hint.
  A site that is not built in calls `registerPlatform()` from the user
  layer; a source id no descriptor claims gets a bare descriptor named after
  it, so a custom source still gets an account without a core edit.
  A descriptor may list `aliases` (names a channel uses for it:
  `angellist`, `wwr`, `linkedin-easy-apply`) and `hosts` beyond its
  `home`. `resolveBoardId(nameOrHost, aliases?)` matches, case-insensitively,
  an id, then an alias or source id, then a host (subdomains included),
  then `Config.platformAliases`: `{ "<board id>": { "aliases": [...],
  "hosts": [...] } }`, where the owner names boards no descriptor claims.
  Nothing matched is `undefined`; the core lists no private board.
- **Fractional and executive portal catalogue** (PANT-3192): tier 1
  (btg, catalant, operators, shiny, braintrust, gofractional, linkedin,
  micro1, wellfound, contra, ateam) and tier 2 (solace, bluwave, chameleon,
  cerius, ey-gignow, toptal, dialectica, begun, interimexecs) descriptors
  carry `tier`, `inboxPages`, `openProjectPages` and `applicationPages`
  where the platform has them, `signInMethods` (metadata only, the
  `ACCOUNT_SIGN_IN_METHODS` vocabulary) and `ssoIdps`, the identity
  providers it signs in with. A page is **verified** only when it is
  `confirmed` and has a `checkedAt` date (`pageVerification()`); a sign-in
  address is verified when `signInCheckedAt` is set. Each platform has one
  origin allowlist in `PLATFORM_ORIGINS` (`src/lib/sources/origins.ts`,
  beside `SOURCE_ORIGINS`), each origin with an optional `verifiedAt`.
  `resolveAllowedOrigins()` reads it last (after `SOURCE_ORIGINS` and the
  source's own `settings.allowedOrigins`), so a platform that is not a scan
  source still resolves to its allowlist and no configured scope changes.
  Identity-provider origins live in `SSO_IDP_ORIGINS`, keyed by IdP id
  (`google`, `microsoft`, `linkedin`), never in a platform allowlist; an
  IdP session is its own stored entry, injected beside a platform's
  session and never merged into it. LinkedIn is the one IdP that is also a
  platform (`SSO_IDP_PLATFORM`): its sign-in runs on www.linkedin.com, so
  its IdP session is the linkedin platform's own. Tests fail if two
  platforms' allowlists overlap or an IdP origin sits in another
  platform's allowlist. Unverified addresses and origins are allowed;
  `unverifiedEntries()` lists them and `list_accounts` reports them. Which
  platforms the owner has accounts on stays in their `accounts` config.
- **Health** (`health.ts`, pure) is derived, never stored: the session of
  each linked source (`inspectSession()`: readiness and expiry), the last
  run of each linked tracker (`latestTrackerRuns()`, stale after
  `trackerStaleAfterHours`), the last scan that returned a gig from each
  linked source (`lastSeenBySource()`), and the last profile snapshot
  (none until profile snapshots land; `loadAccountsView()` takes them as
  `profileSnapshots`). An account with no `sourceIds`/`trackerIds` links
  the configured sources and active trackers its platform lists.
- **Offers** (`offers.ts`): an enabled source or active tracker whose
  platform no account covers yields an offer with a suggested entry. The
  sources editor and `/config/accounts` show it with a "Create account
  entry" button.
- **Reads and writes** (`registry.ts`) work on `readRawConfig()` only, so
  no secret is ever resolved; writes go through `saveConfig()`.
  `upsertAccount()` keeps invalid hand-edited entries verbatim and
  `removeAccount()` is idempotent.
- **Surfaces**: the `/config/accounts` page (`accounts-client.tsx`,
  `account-actions.ts`) and the MCP tools `list_accounts` (read-only) and
  `update_account` (add/replace by id, or `removeId`). Both answer short
  by default (#557), since the whole registry with every platform
  descriptor runs past 100K characters: `list_accounts` returns one row per
  account (`summarizeAccounts()`: id, platform, sign-in method, overall
  health) plus invalid entries, offers by platform, and `unverified`, the
  catalogue addresses and origins of the owner's accounts' platforms that
  were not seen live; `{id}` returns that
  account's entry, health signals, program states and platform descriptor
  (`accountDetail()`); `{detail: true}` returns the whole view.
  `update_account` returns only the entry it wrote, or `{id, removed}`.
  Everything passes through `redactSecrets()` as well.

- **ATS candidate accounts** (`ats.ts`, PANT-1962): platforms
  `mygreenhouse` and `workday`. Workday has one shape: a single account
  entry whose `tenants` lists every employer tenant the owner is
  registered on (hosts such as
  `acme.wd5.myworkdayjobs.com`, lowercased; anything else is refused).
  `upsertAccount()` refuses a second Workday entry under another id and
  names the entry to extend.
  `atsPortalForUrl()` says which portal (and tenant) an address belongs to
  and `atsAccountFor()` finds the covering account. Sign-in method
  `email-code` records that the portal emails a one-time code; the code is
  never stored. When a Greenhouse form offers a MyGreenhouse sign-in to
  reuse a saved profile, the driver reports `profileReuse` on its snapshot
  and the run's `ApplyResult`, and the apply loop adds
  `profileReuseNotice()` to the result note: the covering account by id,
  or a hint to add one. The driver never signs in.

Nothing here signs in, edits a profile or sends a message.

### Board care (`src/lib/accounts/board-care/`, #661)

A staggered weekly check of every account in the registry, on unless
`Config.boardCare.enabled` is `false`.

- **Rota** (`rota.ts`): `planRota()` gives each account one of
  `boardCare.days` (Monday to Friday by default): the owner's day in
  `boardCare.sites[id].day` first, then the stored day, then the lightest
  day for a new account (the earlier day on a tie). `sites[id].paused`
  leaves a site out; `sites[id].skip` lists local dates it is skipped.
  `dueToday()` dates each site's weekly check on its day, in the owner's
  time zone: outstanding checks run oldest date first, at most
  `dailyMax` (3) a day, counting the checks already made that day, so a
  missed day is caught up without doubling the load. A week missed
  entirely owes one check; a site placed after its day waits for next
  week. On a day outside `boardCare.days`, only the sites the owner put on
  that day run. `overCapacity` says when the days cannot hold
  every site. The rota is computed on read; the scheduler's daily brief job
  stores new accounts' days (`refreshBoardCareRota()`, given only the
  account ids, `boardCare` and the time zone), so a site keeps its day when
  others are added.
- **Check** (`check.ts`, pure): `checkSite()` returns a status per area
  (signed in, published, location, resume, availability, roles, setup,
  images, features, inbox), `unknown` for an area nothing was read for.
  Published reads the public page as a signed-out client sees it: a page
  that does not load, `published: false`, visibility `hidden` or
  `private`, or a saved editor field (headline, summary, location,
  availability, rate, titles, skills, roles, image count, offer) the public
  page shows differently is a finding. A field the public page does not
  show at all is not compared, and order, case and spacing do not count.
  The resume area compares the file the board has on file (title, upload
  date where shown) with the labels and file names of
  `applyProfile.resumes`; a title in `boardCare.retiredResumes` or one not
  in the current set is a fix-now item naming the current file, and an
  upload date older than the current resume is noted.
  Roles come from the profile audit's employment findings.
- **Fixes** (`fixes.ts`): every fix carries its exact text, a kind and a
  mode. Only a `fact` the owner confirmed (`boardCare.facts`, the home
  base city, the one current resume, an end date from the career record)
  gets mode `apply`, and only under `boardCare.fixPolicy.confirmedFacts:
  "apply"`. Claims, rates, headlines, deletions, messages, joins and terms
  always wait for approval. A feature is paid when the reader says so or
  leaves it unflagged and its title reads like a paid plan (`PAID` in
  `index.ts`); with
  `boardCare.freeOnly` it is dropped from the fixes and the notes and only
  counted in `suppressed`. Stored items are read under the current policy,
  so a policy change applies at once, and an open location or
  availability fix whose fact the owner has since changed is dropped.
- **Similar members** (`peers.ts`): only counts are taken from members the
  board shows (introduction length, roles, images, testimonials, offer
  words, whether the offer names a price); `comparePeers()` reports where
  the owner sits below the median of at least three. No peer text is ever
  stored or returned.
- **Owner queue** (`owner-queue.ts`): interviews, tests, videos, sign-ins
  and agreements, each with minutes, why and a link; setup steps are
  classified by `ownerTaskKind()`. `offerOwnerTasks()` offers three at a
  time, sign-ins first, then the quickest.
- **Store** (`src/lib/store/board-care.ts`): `board_care_rota`,
  `board_care_checks` (each check's result) and `board_care_items` (fixes
  and owner tasks). A fix can be marked `applied`, `approved` or
  `dismissed`, an owner task `done` or `dismissed`. A later check that read
  an item's area and no longer raised it marks an open or approved item
  `resolved`; raised again, a resolved or applied item opens again.
  Reader-reported owner tasks and new-feature fixes are never resolved
  this way (nothing shows them gone); they stay until marked. Anyone with
  the MCP tool can mark a fix `approved`, so the mark is not proof the
  owner approved (#751): approved fixes are listed in the brief's
  `markedApproved`, never in `ready`, and no step treats the mark as the
  owner's approval.
- **Entry points** (`index.ts`): `readBoardCare()` writes nothing;
  `recordBoardCareCheck()` merges what the caller read with the stored
  snapshots (editor or preview, public or client), the profile audit and
  new platform watch items since the last check, then stores the check.
  The daily brief carries `boardCare` (what was fixed since yesterday,
  approvals, ready facts, fixes marked approved, three owner tasks, today's sites and any site
  not checked in the last 7 days) when an account is registered. MCP:
  `get_board_care`, `record_board_care_check`,
  `set_board_care_item_status`.

Board care never signs in, edits a board or sends a message: the agent
reads the site in its own browser and records what it saw, and marks a
fix applied only after it applied it.

## Daily brief per line of work (`src/lib/daily/`, PANT-1910)

A line of work is a config group. For each line and local day
(`profile.timezone`) the daily brief has three parts:

- **Top list** (`brief.ts`): gigs with status `new` whose own group is this
  line, first seen since yesterday's local midnight, ranked by a weighted sum
  of posted pay, fit and closing date. Pay uses the posted rate only (never
  the owner's ask or floor). The closing score counts only where the source
  stated a date: `Gig.closesAt` (`closes_at` column), filled from JSON-LD
  `validThrough`, a custom source recipe or the Pantheon adapter
  (`src/lib/sources/closes-at.ts`). A gig already closed is left out. When
  fewer than `size` qualify, still-new gigs from the last `carryOverDays`
  days fill the list, flagged as carried over. The list is a stored snapshot
  (`daily_briefs`, one row per day and group, `src/lib/store/daily-briefs.ts`)
  so it does not reshuffle on every page load.
- **Actions** (`actions.ts`), read live: open questions from the needs-answer
  store, applications parked on human verification or with an unconfirmed
  send, open issues tied to an application, interviews, follow-ups and
  deadlines from the application-due list. An action whose gig matches no
  configured group is shown on the first line, so nothing is dropped.
- **Since yesterday** (`activity.ts`), read live: sent, replies, rejections
  and other ledger events since yesterday's local midnight.

`Config.dailyBrief` (all optional; defaults in `settings.ts`): `size` (10),
`refreshesPerDay` (4, the maximum), `weights` `{pay, fit, closing}`,
`closingWindowDays`, `carryOverDays`. The day is cut into `refreshesPerDay`
equal slots from midnight. The scheduler's own minute job
(`dailyBriefJob` in `src/scheduler/index.ts`, independent of the scan
schedule) calls `refreshDueDailyBriefs()`, which rebuilds a line's snapshot
once per slot and never writes config. Reading (`readDailyBrief()`,
`readDailyBriefs()`) builds a snapshot in memory when none is stored yet and
stores nothing.

Completing an action (`complete.ts`, `completeDailyAction()`) calls the
existing store function for its kind: `answerNeeded` / `dismissNeedsAnswer`,
`markApplicationSent`, `resumeAfterHumanVerification`, `requeueApplication`,
`resolveIssue`, a `followed up` application event, or `ackDailyAction` for
items with nothing else to record (`daily_action_acks`; the key includes the
deadline or message, so a new one shows again). It sends nothing itself:
a requeued application is still sent by the apply loop under the submit
policy.

Surfaces: `/[group]/today` (`src/app/[group]/today/`, server component plus
Server Actions as plain form targets, one per completion kind) and the
read-only MCP tool `get_daily_brief`. `/today` remains the unscoped
shortlist and links to each line's page. An interview action links to
`/gigs/<key>/interview`.

## Assessment policy (`src/lib/assessments/`, PANT-1966)

The owner's rules decide which assessments are worth taking before anyone
opens one. Every rule lives in `Config.assessmentPolicy`; the core holds
none of them.

- **Policy** (`AssessmentPolicy`, schema `AssessmentPolicySchema`):
  `maxMinutes`, `acceptedKinds` (`algorithmic`, `multiple-choice`,
  `take-home`, `system-design`, `recorded-interview`),
  `requireConversationFirst`, `exceptions` (`researchRoles`,
  `usesTestedSkills`, `minHourlyRate`, `minAnnualPay`, `interestTags`,
  `companies`), `weekdaysOnly` with `weekendReply` (`ask-weekday` or
  `withdraw`), and the `alternatives` a decline offers (`walkthrough`,
  `system-design`, `paid-trial`).
- **Detection.** Every connected mailbox (each mail source, so a secondary
  mailbox too), board thread and ATS page is swept for invites;
  `assessment_requests` keeps one row per invite, with the mailbox it came
  from, matched to its application the way any mail outcome is
  (`matchMailOutcome`). `extractAssessment()` (`briefing.ts`) classifies
  the text: kind, platform, time cap and stated typical time, sections,
  one sitting, skip rules, anti-cheat and deadline. Whether a person has
  spoken with the owner yet comes from the stage history before the invite.
- **Verdict** (`policy.ts`, `assessmentVerdict()`): no policy => ask. The
  weekday rule declines whatever else holds (Saturday or Sunday deadline,
  or under 24 weekday hours in a window that crosses a weekend, read in
  `profile.timezone`). Otherwise an exception => take; a broken rule =>
  decline; anything the invite does not say => ask. Every verdict carries
  its reasons. It shows on Today's assessment action and on the due list.
- **Reply** (`replies.ts`): a decline gets a short draft
  (`assessmentReplyDraft()`) that declines and offers the alternatives,
  asks for a weekday window, or withdraws. It is sent only under the reply
  approval policy (`schedulingPolicy`, kill switch): approved on Today
  under `on-approval`, or under `auto` only to listed senders or stages, in
  the invite's own Gmail thread. A send that failed after its claim is
  `check-send` and never resent.
- **After the fact.** `recordApplicationStage()`
  (`store/application-stage-record.ts`, MCP `set_application_stage`)
  records `withdrawn` or `assessment-declined` (an event; the stage stays)
  for an application that already exists.
- **Memory and analytics.** Company memory keeps which companies screen
  with algorithm quizzes and at what step (`CompanyRollup.assessments`);
  `computeAssessmentAnalytics()` counts invites by kind and verdict for
  `/metrics` and `get_metrics`.

## Outreach approval (`src/lib/outreach/`, `src/lib/votum/`, `guard/`, PANT-3743)

Off unless `Config.outreachApproval.enabled`. With it on, no outreach is sent
before the owner approved that exact text with a passkey in Votum; see
[outreach-approval.md](outreach-approval.md).

- **Client** (`votum/client.ts`): the only code that talks to Votum, over its
  Unix socket. Every failure is a `VotumError`: `refused`, `unreachable` (the
  call never arrived) or `unknown` (it may have). None of them allows sending.
- **Requests** (`outreach/approval.ts`, table `outreach_messages`): one row
  per draft and conversation. `releaseApproval()` moves a row from `approved`
  to `releasing` before it asks Votum, so it asks once; a lost answer ends in
  `unknown`.
- **Replies GigRadar sends** (`outreach/reply.ts`): `sendSchedulingReply()`
  and `sendAssessmentReply()` keep their checks, claims and logs, and send
  only the message that Votum returned. The scheduler's review goes on with
  requests that were approved meanwhile.
- **Switching** (`outreach/switch.ts`, `outreach/marker.ts`): `on` also writes
  `outreach_approval_marker`, and only `off` empties it. `approvalOn()` throws
  when the mark is there and the config says off, so a setting that an older
  build dropped sends nothing. `saveConfig()` keeps
  `schedulingPolicy.outreachApproval` while it is on, which builds without
  approval refuse to load. `replyHold()` keeps a reply that has a row in
  `outreach_messages` from going out while the setting is off, until the
  owner's choice is in `owner_choice`.
- **Recipients** (`outbound/recipient.ts`): `mailboxAddress()` is the only
  code that decides which address a mail goes to. The scam check, the request
  and `gmailMime()` all use it, and use only what it returns. It gives nothing
  unless there is exactly one address, and nothing for an encoded word
  (`=?...?=`) in the address or an encoded name that holds an address.
  Which spellings are the same person for
  a scam mark is in `forensics/same-person.ts`.
- **Drafts of agents** (`outreach/drafts.ts`, `src/mcp/tools/outreach.ts`):
  filed and released here, sent by the agent under `guard/send_guard.py`.
- **Contracts** (`outreach/contracts.ts`): the DocuSeal provider refuses to
  send while approval is on, unless `contractsWithoutApproval` is set.
- Applications do not use any of this. A new way to send outreach has to.

## Apply loop (`src/lib/apply/apply-loop.ts`)

The engine, the queue and the stores meet in one file. Nothing in it
touches a browser: the caller passes `openActuator`.

| Function | What it does |
|---|---|
| `enqueueGigForApply(gigKey)` | Queues a known gig. The platform comes from its URL; the top of its posted rate and "has a draft" set its place in the drain order. Idempotent. |
| `runNextApplication({platform, config, openActuator, lane})` | One item: claim (`nextApplyItem`), start an attempt row, run the engine, record the result (`recordApplyResult`). |
| `drainApplyQueue(...)` | Repeats until the queue is empty, the cap is reached, the platform says stop, or `max` items ran. |
| `answerNeeded(id, {answer, topic})` | Saves the owner's answer to answer memory, writes it to the career graph as owner-confirmed evidence on every node it names, closes the inbox item, requeues what waited only on it. |
| `markApplicationSent(id)` / `requeueApplication(id)` | The owner's two answers for a parked application: it went through, or it did not. |
| `applyOverview(config)` | The queue by platform (counts, cap, left today, hold), open questions, items that need a human, filled-not-sent items, applications sent today (UTC), whether each gets a tailored resume, and the tally. |

The engine's ports are bound like this:

- **knowledge**: `Config.applyProfile` (email, phone, LinkedIn URL) plus
  `recallAnswers()` over answer memory. `profile.name` is a display name
  and is never typed into a form: a name field is answered from answer
  memory like any other question, so the first form that asks puts it in
  the inbox once. An answer saved for one posting (category
  `posting:<gigKey>`) is only recalled for that posting, and never feeds
  another gig's draft. A question is posting-specific when it is a long
  free-text prompt or a short one about this company or role
  (`isPostingQuestion()`).
- **decideSubmit**: first `extendApplyLease()` (a lane that lost its lease
  does not send), then `evaluateAutoFire(gigKey, config, {channel:
  "agent"})`. That is the same decision engine every other send path uses,
  so the mode, the overrides, the daily cap, dry run and the kill switch
  all apply. Not allowed means the form is left `filled`.
- **findDuplicate**: `findDuplicateApplication()`.
- **onNeedsAnswer**: `raiseNeedsAnswer()`. A long free-text question is
  scoped to the posting; anything else is asked once for every posting.
- **onConsent**: `logConsent()`.

`config` may be a function. It is then read before each item and again at
the moment of sending, so the kill switch, dry run or a policy change
stops even the application being filled; the runner passes one.

`answerNeeded()` takes only an open item. A choice question takes one of
its choices. A posting-scoped question is saved under that posting's
category. A saved answer is only ever replaced by a new answer to the same
question: colliding default topics get a suffix, and an explicit topic
that already holds another question is refused.

Limits to know about:

- The decision engine requires a draft for every mode (`no draft exists`
  otherwise), so a queued gig with no draft is filled and left unsent. The
  draft's text is not what goes on the form; the form is filled from saved
  answers.
- `submitPolicy.dailyCap` is checked at the moment of sending and not
  reserved. Two drains on different platforms running at once can each
  pass the check and overshoot by one. The per-platform cap is not
  affected.

What the loop guarantees whatever a driver does:

- The kill switch stops it before anything is claimed or opened.
- A gig whose submit mode is `manual` is never opened; the attempt is
  recorded `blocked`.
- An application whose outcome is unknown is never retried unchecked.
  That covers an earlier attempt that was interrupted, and an attempt
  where the submit control was clicked and no confirmation was seen
  (whatever the engine called the result). It is recorded `needs-human`
  with `outcomeUnknown`, the queue keeps it flagged `needsCheck`, an issue
  asks the owner to check the site, and the `/apply` page offers the two
  answers: `markApplicationSent()` ("it was sent": recorded as an
  application, finished in the queue) or `requeueApplication()` ("it was
  not sent": the flag is cleared and the form is opened again).
- A `submitted` result is also written with `recordApplication()`
  (channel = the platform), which marks the draft submitted and the gig
  applied, so dedupe and the daily cap see it on every channel.
- **Challenges go to the person, never to the engine** (PANT-1867). A
  reCAPTCHA, hCaptcha, Cloudflare check or emailed security code is
  reported by the driver as `human-verification` with its kind
  (`FormSnapshot.humanVerification`), and the engine stops there wherever it
  shows (on open, after the fill, after the submit click) with
  `needs-human` and `ApplyResult.humanVerification`. It performs no further
  action on the page and never clicks submit past a challenge; nothing in
  the code fills a response token or calls a solving service
  (`engine/__tests__/human-verification.test.ts` pins both, over every
  challenge fixture). The loop keeps the item `parked` (not failed) and
  raises an `"Application needs human verification"` issue
  (`HUMAN_VERIFICATION_ISSUE_TITLE`) whose context names the queue item,
  the gig, the form URL and the challenge kind. The page is left as filled:
  the optional `handOff` dep (`ApplyDeps.handOff` /
  `ApplyLoopOptions.handOff`) receives the live actuator, and when it
  returns true the engine does not close it. `apply:drain --headed` hands
  every challenge page to the person this way; headless runs close the
  page, and on `/issues` the issue renders the same verification co-pilot
  as a scan's, opened by `openApplyCopilotAction(issueId)` on the item's
  form URL read from the stored issue (`openApplyCopilotSession()`, a real
  Chrome window with no stored cookies, one per item). Finishing it
  (`finishApplyCopilotAction(sessionId, issueId, how)`) closes the window,
  resolves the issue and does what the owner picked. "Cleared it: put it
  back in the queue" (`how: "requeue"`) calls
  `resumeAfterHumanVerification()`, which puts the item back in the queue.
  "I sent it myself" (`how: "sent"`) calls `markApplicationSent()`, so an
  application the person sent from that window is never sent a second
  time. An item whose submit was already clicked (`needsCheck`) is not
  requeued: it may have been sent, so it waits for the owner's answer on
  `/apply`.
- Any other `needs-human` before a submit (a sign-in wall) raises an issue
  with the posting's URL.
- The result log stores question labels and where each answer came from,
  never an answer's value.

Surfaces: the `/apply` page (`src/app/apply/`), eight MCP tools
(`src/mcp/tools/apply.ts`), and the runner `npm run apply:drain --
--platform <name> [--max n] [--headed]` (`src/lib/apply/drain-cli.ts`),
which opens pages with Playwright. With `--headed`, pages stay open so a
filled or stuck form can be finished by hand.

A browser agent using the same gigradar MCP instance can call
`report_browser_apply` with the observation time, platform ID, and a unique
`reportId` (reuse that ID on retry). Use `filled` after saving a form on the
site, or `needs-answer` with the known gig key and each verbatim question, field
kind, and visible options. The posting link comes from the existing queue
item or known gig. Supply `postingUrl` when creating the queue row with a
different posting link. Both runners park these results in the same queue,
and the owner saves answers from the Apply page.

Report `rate-limited` at the platform level to hold that queue for 24 hours
from the observation. Include `reserveSlots` with any report or send a
standalone `budget` report. Apply displays the latest reported reserve
alongside the local rolling cap for up to 24 hours after it was observed.

Not done yet: the scheduler does not drain the queue (PANT-1877), nothing
enqueues matches automatically, the browser the runner opens has no saved
sign-in session, and the runner has only been exercised against saved
fixtures, not a live site.

### Stuck applications

The first work-together action creates one `stuck_work` row per gig and
episode start. The holder renews a lease (`apply.stuckLeaseMinutes`, default
30). Queue claims skip leased gigs and parked checkpoints. See
[park and resume](park-resume.md). Submit policy holds parked work until clearance. Read work state first, then queue, then
needs_answer for questions and issues for display. Explicit new blocks
reopen cleared work. Expiry releases the holder without another alert.
Closure or inactivity (`apply.stuckAutoAbandonDays`, default 7) abandons
with a warning. Submission and abandonment complete queue items and
resolve the issue atomically. Undo parks the item and restores the same
episode. `apply.stuckAbandonReasons` extends Today's presets.

`listStuckApplications` in `src/lib/apply/stuck.ts` derives one episode per gig
from browser reports, attempt history and the queue. A `blocked` or
`needs-answer` report, a parked `needs-answer` item, a `needs-human` attempt
or an explicit T3 relay stop qualifies immediately. A `started` report or
running attempt without an outcome qualifies after `apply.stuckAfterMinutes`
(default 20, minimum 1). Open owner work pauses the timeout.

A filled report, a submitted attempt or an application recorded for that gig
at or after the episode start ends the episode. A reasoned ignore or abandoned
owner work also clears the alert. The next sweep reconciles open error issues
by `stuck:<gigKey>:<episodeStartedAt>`. Browser blocker reports and T3 handoffs
trigger a sweep immediately. The scheduler sweeps every five minutes even
when discovery is off. Read-only MCP views merge current evidence with saved
issues without creating alerts. A stuck application is a `needs-answer`
notification when only the owner can continue it, see [Notifications](#notifications-srclibnotify-pant-4782).

### Guided mode (`src/lib/apply/guided/`, PANT-3920)

Guided mode walks the owner through the stuck applications one at a time.
`session.ts` is a pure state machine; `service.ts` keeps it in
`guided_sessions` (`src/lib/store/guided.ts`, revision-checked writes); the
MCP tools in `src/mcp/tools/guided.ts` drive it.

- One application is open. The next opens only when it is sent, skipped,
  parked or blocked. Steps are numbered and marked in order. The agent marks
  only its own steps and never a human check.
- `findExtraSteps()` reads the posting for extra steps ("run this command
  before applying"). They are owner steps, shown quoted, never executed, and
  the submit step is refused while one is open.
- Sent needs the site's success page URL or a confirmation email id and goes
  through `recordApplication()` (channel `guided`), which closes the stuck
  episode. Skipped, and blocked after `HUMAN_CHECK_REFUSAL_LIMIT` (2) refused
  human checks on one form, abandon the episode, so it does not come up
  again. Parked leaves it open, and it comes back the next time guided mode
  starts. A refusal counts only after the owner marked the check done.
- The agent pressing Submit asks the submit policy (`checkSubmit`, route
  `browser`) first; when it says no, the owner presses Submit and marks the
  step. No mode is made unreachable.
- After a failed submit, `checkAfterFailedSubmit()` compares the snapshot
  with the answers the run filled, plans the restore through the driver and
  returns labels only (MCP `audit_guided_form`, read-only).
- `overlay.ts` draws the panel (closed shadow root, text only) and the
  highlight, and draws it again on every page load, so it comes back after a
  reload. `voice.ts` speaks the current step and parses short replies for a
  voice adapter (`GuidedVoicePort`); `voice-turn.ts` (`guided_voice_turn`)
  applies one utterance to the stored session. The start/get tools return
  the panel as `panelScript`. `by: "owner"` is the caller's word, not proof
  a person acted. See [guided-mode.md](guided-mode.md).

## Public research gate (`src/lib/research/public-info.ts`, PANT-2754)

Before gigradar applies to a gig, or drafts, reaches out or submits for a
funding program, it reads the public pages about it through the SSRF-safe
`fetchAndExtractLink()`. It keeps a sourced dossier in
`public_research_dossiers` (`src/lib/store/research.ts`).

- `Config.researchGate` sets each lane to `off`, `advisory` or `required`.
  Both lanes default to `required`.
- A login wall or a failed fetch is recorded with no facts.
- Published caps become `company_apply_policies` rows with source
  `research`.

Where it is enforced:

- `checkApplicationResearchGate()` runs inside `evaluateAutoFire()`, so every
  submit mode is covered.
- `ensureApplicationResearch()` researches before enqueue, the apply loop,
  `attemptSubmit()`, drafts and prep. Drafts and prep get the facts as an
  untrusted prompt block.
- `assertFundingResearchGate()` guards the funding stages.
- Recording an application is never gated.

See [research-gate.md](research-gate.md).

## Hiring posts (`src/lib/hiring-posts/`, `src/lib/store/hiring-posts.ts`)

A hiring post is not a `Gig`. A gig is a listing you apply to; a post is a
person you write to. As a gig it would be queued for a form that does not
exist, count as a listing in market numbers, and be compared with real
applications. So it has its own tables, `hiring_posts` and
`hiring_post_readings`, made on first use, and no post creates a gig or a
person.

- The agent reads the post, and core checks the proof: `checkReading()`
  refuses a quote that is not in the text, and `hiring` without a quote for
  the hire and the role. Core has no phrase rules, calls no model and opens
  no post or profile link.
- A reading counts for the text it was made on; the owner's counts over the
  agent's, and all are kept.
- `aside` is worked out when listing, from the reading, `Config.hiringPosts`
  and scam marks. The tools return what a post says only as marked outside
  data (`wrapUntrustedBoardData()`).
- Every write first erases posts not seen for `keepDays`, unless a
  networking follow-up (`hiring-post:<id>:message`) is open.

See [hiring-posts.md](hiring-posts.md).

## Two for today (`src/lib/two-today/`, `src/lib/store/two-today.ts`, `src/app/two/`, PANT-4817)

At most two people a day, each with a dated event, a person and a draft. It
has its own tables (`two_*`), made on first use; people, messages and
relations stay in the people store.

- `collect.ts` gathers events from hiring posts, open gigs and each
  `SignalProvider` (`provider.ts`; DealFrame is the first). A source that
  fails is named, and the others go on. An event without a link and a date
  is kept but never picked.
- `check.ts` is the one answer to "may we write to them?" for the page, the
  MCP tools and other agents. It reads applications, relations, holds, open
  requests and every message store, by profile link, address and every known
  name. A new place where messages are kept belongs in `messagesWith()`.
- `flow.ts` holds every step. A step from the page carries the person,
  channel and version it showed (`TwoContext.seen`) and is refused when they
  no longer match. Sent text must equal approved text. The welcome is made by
  `followUps()` from a stored due time, so a restart neither loses nor
  repeats it.
- `company-map.ts` keeps the chart of a company (`two_maps`,
  `two_map_people`) and builds what the card draws. Each claim is `stated`,
  `guessed` or absent; a role alone only ever gives `guessed`. A chart made
  by hand refuses unclear input and is never replaced by a provider; a
  provider's unclear lines are dropped. `keep-person.ts` is the one way a
  found person enters the people store.
- `door.ts` serves other agents, which write in their own name. It gives a
  person with the email address and marks them taken in one transaction,
  after a fresh check; every other text goes through
  `redactContactDetails()`. `two_holds.given` marks what the door handed out:
  only those count against the day's limit and only they show an address. The
  check may take a bare name for the same person; `emailOf()` never does.
- Nothing here sends, and no MCP tool approves a text.
  What a source says is returned as marked outside data.
- `two_requests` is the shape one outreach list can take over later:
  purpose, channel, person, approved text and status in one row.

See [two-for-today.md](two-for-today.md).

## In person events (`src/lib/store/in-person.ts`, `src/lib/in-person/`, `src/app/in-person/`, #727)

Local networking events are rows in `networking_opportunities` with
`kind = "event"`, so the inbox sweep, the daily brief and the older
networking tools keep working on them. An event moves **Found → Going →
Went → Followed up**, or **Passed** with a reason. Every stage change is a
row in `networking_stage_history`, written by `owner`, `agent` or `source`.
`stage` is written next to the older `status` and `outcome`; a row from
before #727 reads its stage from them (`stageFromStatus`), and
`update_networking_opportunity` keeps the two in step.

- One event, one row: a source ref, an alias, the same canonical link, or a
  close date plus shared title words (`event-match.ts`) is a match. A match
  fills only empty details and records the other source in
  `networking_aliases`.
- An event needs a date and a place. Without both it is listed under
  **Check this**, never under Coming up, so a newsletter stays out.
- People met are `people` rows linked through `networking_people`, each with
  a note and what was promised. A Went event keeps an open follow-up date,
  and the existing `networking-follow-up` due item puts it in the daily
  brief.
- Nothing here signs up, pays or sends. Paid events are marked. Add to
  calendar downloads an `.ics` (`/in-person/<id>/ics`) and is hidden for an
  event that came from a calendar invite.
- Sources (`src/lib/in-person/sources.ts`) only parse text they are given:
  a community `.ics` feed, or a page's schema.org `Event` JSON-LD from the
  owner's own tab. gigradar fetches nothing from these sites. See
  [in-person-sources.md](in-person-sources.md) for each site's terms.
- Settings: `Config.inPerson` `{ area, travelCities, topics, eventsPerMonth }`.

## Offer comparison (`src/lib/offers/`, `src/lib/store/offers.ts`, #725)

Compares two or more job offers over four years and shows every
assumption behind the numbers. The math is pure: it makes no network
calls and reads no config. Share prices come in as figures the caller
looked up.

- Every number is a `Figure` `{value, source}`. The source is `letter`,
  `looked-up` or `estimate`. A `looked-up` figure must also carry
  `lookedUpFrom` and `asOf`, or the schema refuses it. Defaults the core
  fills in (3% raise, 5% share price growth) are labelled `estimate`.
- One formula for every row (`FORMULA` in `compare.ts`), in three cases:
  no growth, expected growth, and equity worth 0. Rows: base, guaranteed
  bonus, target bonus above the guarantee, sign-on by the year it is paid,
  benefits, and one row per grant.
- Equity vests on the real schedule (`vestEvents()`): the cliff,
  monthly/quarterly/yearly periods, and back-loaded year percents.
  Options count only above the strike. A public grant is valued at the
  market price, not the offer price. The tool warns when the two differ
  by more than the tolerance, or when the market price is not from the
  offer day. A private grant uses the common-share value, never the
  preferred price. It is counted apart from cash as "cannot be sold
  today" and left out of the total. A refresh grant counts only when it
  is in writing.
- `readOfferLetter()` reads the numbers out of a letter's text with plain
  patterns and gives each one with the sentence it came from. It lists
  what is missing, such as the market price on the offer day. It calls no
  model. It reads at most `MAX_LETTER_LENGTH` (100,000) characters and
  caps a written number at 20 digits and commas, so a huge paste returns
  at once instead of holding the process (#751).
- The store keeps an offer as a draft until the owner confirms it
  (`confirm_offer`). Only confirmed offers can be compared, and editing an
  offer makes it a draft again. The letter's full text is never stored,
  but the sentence each figure came from is: it is saved with the draft
  in `found` (`found_json`) until the offer is deleted (#751). A read
  (`list_offers`, `getOffer()`) never creates the table, and
  `get_offer_comparison` refuses an offer listed twice.
- `lookBackOffer()` values an old offer at the real price on each vest
  date. A vest with no price is listed, never guessed.

MCP tools: `list_offers`, `save_offer`, `read_offer_letter`,
`confirm_offer`, `get_offer_comparison`, `get_offer_look_back`,
`delete_offer`.

## Refer out (`src/lib/referrals/`, `src/lib/store/referrals.ts`, #659)

Some good gigs are not right for the owner: they pass on them, or a gig
scores well on everything except match. Refer out matches those gigs to
people in the owner's network who agreed to be matched. GigRadar never
contacts anyone: it drafts, gates and keeps records.

- **The list.** A gig goes on the list with `markGigReferOut()`, with a
  reason: `passed`, `match-gap` or `manual`. `suggestReferOut()` offers
  gigs the owner passed on (status `ignored`). `match-gap` is set by the
  caller for now: suggesting those gigs needs the owner-side five-part
  score (#658), which will use the same `combineFiveParts()`. Gigs the
  owner applied to (status `applied`/`interview`, a recorded application,
  or an outcome other than `expired_unapplied` on a closed gig) are refused
  unless `allowApplied`, and are hidden from `listReferOut()` unless
  `includeApplied`. `sharedReferOutList()` is the view for showing to
  someone else. It never shows an applied gig, a name, a fee or a note.
- **People.** Each person has skills, work types (fractional, interim,
  contract, full-time), an optional rate range, locations, remote-only
  and resume text. Saving one needs `consent {at, how}`, their recorded
  yes to being matched. Removing a person also deletes every
  introduction kept about them.
- **Matching.** `scorePersonForGig()` scores a gig from the person's side
  on the five parts (compensation, the job, type of work, company,
  match) and combines them with `combineFiveParts()`
  (`src/lib/matching/five-part.ts`). A part the posting does not answer
  is unknown, not zero: it is left out, the rest is scaled to 100 and
  each unknown part takes 3 points off. With fewer than three known parts
  the total is capped at 40. Each part carries a reason. A hard limit
  (location outside the person's places, remote-only against an on-site
  gig) excludes the person instead of scoring them low.
- **Employers that refuse.** `postingRefusesAgencies()` finds the
  sentence where a posting refuses agency or third-party submissions.
  The owner's recorded stance (`set_employer_referral_policy`) wins over
  the posting text. An employer that refuses, or replies that it does,
  is marked; its gigs are skipped and cannot be marked.
- **The note to the employer.** `draftReferralInquiry()` drafts a note
  asking whether the employer accepts introductions and on what terms.
  It names nobody. The owner must approve it before it can be recorded
  as sent; editing it makes it a draft again, and a sent note cannot be
  changed. The owner sends it themselves. The store cannot tell who calls
  `approve_referral_inquiry`; its description tells agents to call it
  only after the owner approved that exact text.
- **Sharing a person.** `introductionPacket()` and `recordIntroduction()`
  are refused until both hold: the person said yes to this specific role
  (`record_referral_role_consent`) and the employer agreed to terms.
  `shareBlockers()` lists what is still missing for each match.
  Withdrawing the person's yes, new terms that are not agreed yet, or a
  refusal from the employer block sharing again.
- **Records.** Per gig: the employer's terms and when they were agreed.
  Per person and gig: the role consent, the introduction date, the
  outcome (pending, interviewing, hired, declined, no-response) and the
  fee (amount, currency, status none/agreed/invoiced/paid).

Out of scope: contracts, invoicing and recruiting-licence rules.
**Before charging a fee, check the rules where you and the employer are:
some places require a licence or registration to place candidates for a
fee, and a fee needs a written agreement with the employer.** GigRadar
only records what was agreed.

MCP tools: `list_refer_out`, `suggest_refer_out`,
`get_shared_refer_out_list`, `mark_refer_out`, `unmark_refer_out`,
`list_referral_people`, `save_referral_person`, `remove_referral_person`,
`set_employer_referral_policy`, `draft_referral_inquiry`,
`approve_referral_inquiry`, `record_referral_inquiry_sent`,
`record_referral_reply`, `record_referral_role_consent`,
`get_introduction_packet`, `record_referral_introduction`,
`update_referral_outcome`.

## Agent integration: MCP server (`agent-integration` epic)

`src/mcp/server.ts` (`npm run mcp`) exposes gigradar over the Model Context
Protocol via stdio: tools, registered from
`src/mcp/tools/*.ts` and `src/mcp/apps/register.ts`, that cover the dashboard loop.
They are thin clients of `src/lib` (shared helpers such as display filters
and metrics live in `src/lib`, never `src/app`, which `src/mcp` must not
import). Only the pipeline tools (`run_scan`, `reconcile_statuses`,
`retry_source`) call `loadConfig()`; every other tool reads
`readRawConfig()`, and `get_config` also masks any non-`env:` value under a
secret-shaped key. Every tool carries MCP `annotations` with an accurate
`readOnlyHint`. The submit policy is readable and settable here
(`get_submit_policy`, `set_submit_policy`, `engage_kill_switch`), and
`submit_application`, `check_submit` and `set_draft_status` act under it
(`src/mcp/__tests__/submit-policy.test.ts`). See [`docs/mcp-setup.md`](./mcp-setup.md) for the tool table
and client config (T3 Code, Claude Code, Claude Desktop), not duplicated here.

**Answer memory (`src/lib/apply/answer-memory.ts`, table `applicant_answers`).** The owner's confirmed answers to the questions application forms keep asking, one row per topic; saving a topic again replaces it. `recallAnswers(question)` matches a form question against each answer's topic, question and category (never the answer text) and returns nothing when nothing matches: an answer that is not saved is not known, and one answer is never inferred from another. `stageApplication()` passes owner-confirmed answers to `generateDraft()` as applicant data; the MCP tools `list_answers` and `remember_answer` give an agent filling a form the same read and write. An agent's save (`remember_answer`) is always `savedBy: "agent"`, even when the owner stated the answer in the thread; only answers with `savedBy: "owner"` feed drafts and form fills. The owner confirms on the dashboard's Saved answers page (`src/app/answers/`, `confirmAnswer()`): unconfirmed answers first, one-click Confirm (refused if the answer changed since the page showed it) and an edit that saves and confirms. In a thread, the read-only `get_answer_confirmation` tool returns the exact stored answer and the `/answers?topic=` link to show the owner; no MCP tool marks an answer owner-confirmed. The rows are personal data. They live in the owner's database, and are copied to a second memory backend only when the owner configures one (next paragraph).

**Memory adapter (`src/lib/memory/`, #255).** Answer memory is stored through a `MemoryBackend`: `save(record)`, `search(query)` and an optional `remove(kind, key)` over `MemoryRecord`s (`kind`, `key`, readable `text`, the words a search may `match`, structured `fields`, `source`, `updatedAt`).

[Layered memory](PANT-2984.md) adds a Markdown and SQLite facade. Plugins opt in with `accepts(kind)` and must enforce scope and purpose on every read and write. Other plugins receive no layered operations. A rejected kind stays local and never enters the sync ledger.

- **The built-in backend is the SQLite store** (`local-backend.ts`). It is the default and is always written first. Each kind of record is kept by the module that owns its table, which registers a `LocalMemoryKind`; `answer-memory.ts` registers `answer` over `applicant_answers`.
- **A second backend is a plugin chosen in config.** `Config.memory` is `{ backend, plugin?, settings?, timeoutMs? }`. `backend` is the id a `MemoryBackendPlugin` (`{ id, create(settings) }`) registered with `registerMemoryBackend()`. `plugin` is the path of a module that exports one (`memoryBackend`, `memoryBackends` or a default export); it is imported on first use, so a backend needs no core edit. The core names no backend other than `local`. Omitting `memory`, or `backend: "local"`, changes nothing.
- **What the second backend does.** Every saved record is copied to it without waiting (`mirrorToMemory()`); `searchMemory()` asks it first. `recallAnswersFromMemory()`, which the `list_answers` tool uses, returns the local matches and then any further topic the backend names, but only when that answer is saved locally and with the local text. A backend cannot supply an answer the owner did not save, and a corrected answer does not come back in its old wording. The form-filling path (`recallAnswers()`) reads only the local store.
- **Failure.** A backend that is not registered, will not load, names an unset env var, throws, or takes longer than `timeoutMs` (default 5 s) is reported as one open `warning` issue (`memory:<backend>`), and the local store is used. A save or a recall never fails for that reason.
- **Secrets.** Top-level `"env:VAR_NAME"` strings in `memory.settings` are resolved in `src/lib/memory/index.ts` (process environment, then the data directory's `.env`) and passed only to the plugin's `create()`. Every resolved value is removed from a backend's error text before that text is stored in an issue. `config.json` keeps the reference.
- **Status and backfill (#400).** A plugin may implement `status()` (reachable, endpoint without credentials, home, vector mode, collection prefix, auth required); `create(settings, { dataDir })` gets the data directory. `memoryStatus()` reports the configured and active backend, that status and the synced counts; `get_memory_status`, `get_corpus_status` and `npm run memory:sync -- --status` show it. `syncRecordsToMemory()` copies records and records each one in `memory_sync_ledger` (backend, a hash of its config, kind, key, content hash), so a re-run sends only what changed and stops at the first failure; `backfill.ts` builds the records from people memory (redacted as on save), enabled non-`neverQuote` content items and current `owner_confirmed` career nodes with their owner-confirmed evidence. Nothing inferred or proposed leaves the machine. `sync_memory` and `npm run memory:sync` run it.
- **Tests.** `testing/contract.ts` is the backend contract as a vitest suite; it runs against the SQLite backend and an in-memory fake (`src/lib/memory/__tests__/contract.test.ts`), and a plugin runs the same suite.

**People and company memory (`src/lib/store/people.ts`, `src/lib/people/`, #301).** Who the owner dealt with, at which company or agency, about which application, and what was said.

- **Tables** (created by `people.ts` itself on first use, not in `schema.ts`): `companies` (name, `company` or `agency`, first and last contact), `people` (name, role, company, first and last contact), `person_handles` (one row per channel handle; a handle identifies one person), `person_applications` and `company_applications` (how a person or company is connected to an application), and `interactions`. An application is referenced only by its gig key, which is not a foreign key.
- **Interactions** are dated rows of kind `inbound-message`, `outbound-message`, `board-thread`, `interview`, `call-note`, `application-viewed`, `fact` or `note`, each with a `source`, attached to a person, a company, an application, or several. Recording is idempotent. A fact about a person is an interaction of kind `fact`: its text, its source and its date.
- **The inbox sweep feeds it.** After `recordInboxMessages()`, `recordInboxInteractions()` (`src/lib/people/inbox.ts`) turns each swept message that is tied to an application, or that asks the owner for something, into an interaction attached to its sender and to the application's company. It reuses the sweep's own decision about which gig and which outcome, and keeps the subject only where the sweep keeps it; the body is never stored. An automated sender (`no-reply@...`) is attached to the company, not saved as a person. Board threads, interview rounds, call notes and viewed applications are recorded through `rememberPerson()` (the `remember_person` tool); nothing imports them automatically yet.
- **Company rollups** (`companyRollup()`): applications sent, viewed, replied and rejected, with the last outcome and its date. An application counts for a company when its gig names the company, when the company is linked to it (this is how an agency's postings for other employers are counted), or when one of the company's people is linked to it. Only applications in the applications ledger are counted, read through `listApplications()`.
- **History before drafting** (`loadRelationshipHistory(gigKey)`): the companies with their rollups, the people, and every interaction, each with an id to cite (`H1`, `H2`, and `M1`... for notes from a memory service). `generatePrepPacket()` takes it as `context.relationshipHistory`, puts it in the prompt as its own delimited untrusted-data block, tells the model to cite entries by id, and returns what was loaded on `PrepPacketContent.relationshipHistory`. All three callers (the dashboard action, the chat loop, the `generate_prep_packet` tool) load it first. The core has no reply or follow-up generator yet; an agent writing one over MCP loads the same history with `get_person` (`gig_key`), and a generator added later must call `loadRelationshipHistory()` the same way.
- **Memory adapter.** People, companies and interactions are registered kinds of the built-in backend, and every write is copied to the backend in `Config.memory`, if one is set. `searchPeople()` and `loadRelationshipHistory()` ask that backend too: a hit that names a record here adds that record, read from the local store; other text is returned as a note marked with the backend it came from. With no backend configured only the SQLite store is used.
- **Private by default.** Nothing here is sent anywhere except to the configured memory backend and, inside a prompt, to the configured LLM. Neither gets a contact handle: mirrored text and the prompt block carry names, roles and what was said, with email addresses and phone numbers removed from free text. `get_person`, `search_people` and `exportPeopleMemory()` leave contact details out unless asked (`include_contact_details` / `includeContactDetails`).
- **An external backend ships outside core:** [`plugins/memory-http/`](../plugins/memory-http/README.md) speaks plain HTTP to a memory service the owner runs (`GET /health`, `POST /recall`, `POST /remember`). Nothing under `src/` imports it. Its tests run the backend contract against an in-process fake. Its recommended target is gigradar's own Mnemosyne instance (`npm run memory:start`: home `<data dir>/mnemosyne`, prefix `gigradar_`, port 8488 or any port named in `<home>/instance.json`); ports 8477 and 3000, used by shared services, are refused.

**Warm leads (`src/lib/store/warm-leads.ts`, `src/lib/people/warm-leads.ts`, `src/mcp/tools/warm-leads.ts`, #391).** The people the owner could reach out to about an active gig, what the owner says about how they know each one, and outreach calibrated to that relationship.

- **Relationship context** (`person_relationships`, one row per person, created by `people.ts`): `connection_degree` (1, 2, 3) with where it was seen, and the owner's own words: `how_known`, `warmth_tier` (`close`, `warm`, `acquaintance`, `dormant`, `never-met`), `shared_context`, `relationship_notes`. Only the owner fills the last four (`setRelationshipContext()`); nothing infers them.
- **Network connections** (`recordNetworkConnection()`) go through `upsertPerson()`, so the same person is matched by LinkedIn profile (canonicalized by `linkedinProfileHandle()`), other handles, then name and company, and never stored twice. A later sighting only moves the degree closer and never touches the owner's words.
- **Warm leads** (`warm_leads`, one row per person and gig key): the relation to the gig, a status (`needs-context` until the owner said how they know the person and how warm it is, then `ready`, `approved`, `sent`, and the outcome `replied`, `no-reply`, `declined`, `referred`, or `dismissed`), the chosen approach, desired outcome, channel, and the approved message. `detectWarmLeads()` creates them for open applications from the hiring team on record (recruiter, hiring manager, interviewer, referrer) and from connections at the gig's companies.
- **Ask, then plan.** `relationshipQuestions()` lists what to ask the owner. `planWarmOutreach()` returns no options while the required answers are missing; after that it ranks `referral-ask`, `recruiter-ping`, `soft-reconnect` and `second-degree-connect` by degree, warmth, role and the owner's desired outcome, each with why, guidance, a length bound and a template draft built only from what is on record. The personal line is a `[[...]]` placeholder in the owner's words, and the relationship history block comes along for an agent refining the draft.
- **Owner approval is the guardrail.** Core has no send path for outreach. `approveWarmOutreach()` needs `ownerApproved: true`, the owner's relationship context, and a message with no placeholder left; `recordWarmOutreachSent()` refuses a lead without that approval or a message that differs from the approved text, and changing the plan withdraws an approval. A recorded send adds an `outbound-message` interaction (person and gig, not company, so company rollups are unchanged) and a networking opportunity (`sourceRef` `warm-lead:<id>`) with a follow-up after `WARM_LEAD_FOLLOW_UP_DAYS`; its gig key is set only when the application is in the ledger. `recordWarmLeadOutcome()` closes that follow-up and adds the reply to the person's timeline.

The MCP server is becoming GigRadar's main user surface inside T3 Code
(tools plus MCP Apps). What moves to T3, what we drop and what stays as a
local fallback page is decided in [`docs/t3-integration.md`](./t3-integration.md).

## Career tree (`src/lib/profile-ingestion/tree.ts`, `corpus.ts`, `overrides.ts`, PANT-1849)

The config `Profile` is a short summary. The career tree is the long
record behind it: every employer, dated role, client, project and skill
found in the owner's career documents, each with the file and passage it
came from. It lives only in the owner's data directory
(`<dataDir>/profile/`), never in config and never in this repo.

- **Import** (`npm run profile:ingest -- <files or folders> [--site <url>]
  [--linkedin <export dir>]`, `ingestProfileCorpus()` in `corpus.ts`).
  Folders are walked recursively. `.md`, `.txt` and `.csv` are read as
  text, `.pdf` through `pdftotext`, `.docx` `.doc` `.odt` `.rtf` through
  `soffice`. A LinkedIn export's `Positions.csv` and `Skills.csv` are
  parsed directly, with no model call, wherever they sit in a folder. A
  site is crawled from the URL given (a page or a sitemap): same origin only, at most 20
  pages, through the same SSRF-checked `fetchAndExtractLink()` the profile
  form uses. A file that cannot be read or extracted is listed in
  `failures` with its stage and the run continues.
- **Extraction** (`ingestProfileDocuments()` in `tree.ts`). Each document
  goes to the model once and comes back as claims
  (`{kind, name, employer, start, end, passage}`). A claim is kept only
  if its `passage` occurs verbatim in the document; an extraction that
  cites text the document does not contain fails that document. Claims
  are cached in `profile/extractions/<sha256 of the text>.json`, so a
  second run over an unchanged corpus makes no model call.
- **Tree.** `{people, employers, other}` of `ProfileNode`. Every node
  carries `evidence` (source, passage, offset, hash of the file). Nodes of
  one kind and name merge; an employer's name is compared without its
  legal suffix (`Inc`, `LLC`, `Ltd`, ...), so an old and a current resume
  land on one employer node. Where documents give different dates, the
  node keeps each range with its own evidence (`dates` has more than one
  entry): a conflict is shown, never silently resolved.
- **Owner rules** (`overrides.ts`). What the documents get wrong, the
  owner corrects with a rule, and a rule always wins. A rule is an answer
  memory row with category `profile-rule`: `question` is the owner's
  statement in plain words, `answer` is the rule as JSON
  (`same-employer`, `not-employer`, `set-dates`, `rename`, `remove`). So
  rules are listed, corrected, deleted and copied to a memory backend like
  any saved answer. They are applied in `readProfile()` on every read and
  never written into `tree.json`, so a rule takes effect at once and a
  re-import cannot undo it. A node a rule changed carries `overrides`
  (topic and statement); dates a rule replaced move to `supersededDates`
  with their evidence. The snapshot's `rules` lists every saved rule with
  the number of nodes it changed; a rule that matched nothing or is not
  valid JSON is listed with that, never dropped. Because a rule is not
  an answer to a form question, `profile-rule` rows are left out of
  `listConfirmedDraftAnswers()` and of `recallAnswers(query)`.
- **Readers.** All go through `readProfile()` (`profile-store.ts`): the
  `/profile` page, the MCP tools `get_profile_tree`, `search_profile` and
  `save_profile_rule`, and `generateDraft()`, which searches the tree for
  the gig's title and description, sends the matching branch (passages,
  a date range only when there is exactly one, and the owner's statements
  as `ownerConfirmed`), picks the stored resume whose file that branch was
  read from when no resume was chosen, and stamps the passages on the
  draft as `profileEvidence` / `resumeChoiceEvidence`.

A free-text statement is not turned into a rule automatically: whoever
saves it (the owner's agent through `save_profile_rule`) picks the rule
shape, and the statement is kept beside it.

## Career knowledge graph (`src/lib/experience-graph/`, `src/lib/career-graph/`, PANT-2011, PANT-2178)

The career tree (above) is a per-document extraction. The career
knowledge graph is the one queryable record every source feeds: what the
owner built, where, with what, in which domains, with what result, and
what transfers. It lives in `gigs.db` (the owner's data directory), never
in this repo.

- **Module boundary (Experience Graph, PANT-2178).** The store, schema
  and freshness live in `src/lib/experience-graph/`. The module takes its
  database by injection (`configureExperienceGraphStorage({ defaultDb,
  withTransaction })`, or `opts.db` per call) and imports only node
  builtins, its own files and the pure `src/lib/store/text-key.ts`.
  Nothing from `sources/`, `apply/`, `submit/`, `trackers/` or the
  host's db layer; `__tests__/boundary.test.ts` walks the import graph
  and fails otherwise. `src/lib/store/career-graph.ts` is gigradar's
  binding: it plugs in `getDb()`/`withTransaction()` and re-exports the
  module, so existing importers are unchanged.
- **Schema** (created on first use by `ensureCareerGraphSchema()`):
  - `career_nodes`: one row per `(kind, key)`. Kinds are `project`,
    `employer`, `role`, `client`, `skill`, `domain`, `deployment`,
    `outcome`, and since v2 `education`, `coursework`, `concept`,
    `methodology`, `certification` and `milestone`. The key is the folded name; an employer's or client's key
    drops the legal suffix. `attributes` is JSON, merged on upsert: a key
    given replaces the value, a key left out or `null` keeps the stored
    one, so a later source with less detail never erases a fact.
  - `career_edges`: typed, one per `(from, to, relation)`. Relations are
    `role_at`, `client_of`, `part_of`, `uses_skill`, `in_domain`,
    `deployed_as`, `achieved`, `cross_knowledge`, `related_to`, and since
    v2 `prerequisite_of`, `transfers_to`, `practiced_in`, `learned_in`
    and `evidenced_by` (directions are documented on
    `CAREER_EDGE_RELATIONS`). A `cross_knowledge` or `transfers_to` edge
    (transferable experience, e.g. POS work to financial services) must
    carry a rationale; the table refuses one without. `transfers_to` may
    also name the ESCO / O*NET concept bridging its ends in `bridge_ref`.
    Search and `assessKnowledge()` treat both as a transfer, never as
    direct experience.
  - `career_skill_versions`: a skill's version history (`Java 1.4`,
    `Java 21`, `Spring Boot 1.5`...) with optional start, end and note,
    listed as a timeline.
  - `career_evidence`: provenance for a node, edge or version. It holds
    the source kind (`document`, `linkedin`, `site`, `repo`, `answer`,
    `owner`), the source, the verbatim passage, and whether the owner
    confirmed it.
  - `career_facets`: the deep dive's answers per node and facet, or
    `skipped`.
- **Bi-temporal and mastery fields (v2, PANT-2178).** Nodes and edges
  carry `valid_from`/`valid_to` (when it was true in the owner's life,
  partial ISO dates such as `2019` or `2019-05`), `recorded_at`/
  `invalidated_at` (when the graph started and stopped believing it),
  `supersedes_id`, `evidence_refs` (JSON list), `confidence` (0..1 or
  unset) and `confirmation_state` (`inferred`, `proposed`,
  `owner_confirmed`). Nodes add `fluency_tier` (`exposure`, `working`,
  `proficient`, `architect`, `rusty`) and `last_practiced_at`. Writes
  merge like attributes: a value given replaces, null keeps, references
  are added, the confirmation state only rises and `last_practiced_at`
  only moves later. Nothing is deleted to correct a fact:
  `invalidateCareerNode()`, `supersedeCareerNode()` and
  `invalidateCareerEdge()` stamp `invalidated_at` and keep the row and
  its evidence. `listCareerNodes`/`listCareerEdges` take `validAt`,
  `knownAt` and `current`; with none they return every row, as before.
  Search and assessment read only current rows.
- **Freshness** (`src/lib/experience-graph/freshness.ts`) is computed on
  read, never stored: FSRS retrievability `(1 + 19/81 * t / S)^-0.5`
  from `last_practiced_at` (or `valid_to`), with stability `S` by tier
  (45 days for exposure or rusty up to 6 years for architect), 0.9 when
  `t = S`, rusty below 0.7. With no date it is null (unknown), never 0.
  `getCareerNodeDetail()` returns it; `get_career_graph` lists
  `freshnessScore`.
- **Migration.** Widening the kind and relation CHECKs needs a table
  rebuild. `ensureCareerGraphSchema()` detects a v1 store
  (`needsExperienceGraphV2()`) and, in one transaction, copies nodes,
  edges, skill versions and facets into v2 tables keeping every id, drops
  the old tables children first (so no cascade fires) and renames the new
  ones. Evidence rows are untouched. It backfills `recorded_at` from
  `created_at`, valid time from dated `start`/`end` attributes, and
  `owner_confirmed` where owner-confirmed evidence exists. Running it
  again changes nothing.
- **No false negatives.** The graph records only what a source states or
  the owner confirms. A missing field stays unset; ingestion never writes
  "no" or "none". `assessKnowledge()` (MCP `get_knowledge_assessment`)
  answers `direct` (with evidence), `cross_knowledge` (with the owner's
  rationale) or `unknown`, and there is no "absent" answer. A domain
  counts as `direct` only when some work is linked `in_domain` to it. A
  deep-dive skip only stops the question coming back.
- **Ingestion** (`src/lib/career-graph/ingest.ts`, `npm run graph:ingest
  -- [--corpus <dir>] [--site <url>] [--feed <url>] [--linkedin <dir>]
  [--repos-root <dir>] [--repo <path>] [--author-email <addr>]`, MCP
  `ingest_career_graph`). It only adds, so re-running it changes nothing.
  Every path comes from those flags or MCP params; core holds none. It
  runs in four layers:
  - **L1, source registry** (`src/lib/store/corpus-sources.ts`,
    `corpus_sources`). One row per file, LinkedIn CSV, site, feed, rule
    file or repo, with its content hash, status (`ingested`, `cached`,
    `partial`, `failed`, `skipped`) and a plain failure reason. A file
    whose hash is unchanged is a cache hit and is not re-extracted.
  - **Corpus crawl** (`src/lib/profile-ingestion/corpus.ts`). It walks a
    corpus folder recursively (md, txt, pdf, docx, html, json, yaml,
    skipping dot-folders and `node_modules`). Every LinkedIn export CSV is
    parsed by column (`deterministic.ts`). Blogs come in through
    RSS/Atom feeds, sitemaps and the root `MANIFEST.json` (`sites`,
    `sitemaps`, `feeds`, `urls` of public pages). Files in
    `ground-truth-rules/` become owner rules, and a re-crawl never
    overwrites a rule that is already saved. Extraction is
    deterministic first: dates, titles, employers and skills are read by
    pattern, so they survive a model failure. The model only enriches
    the prose. A provider or quota failure marks the source `partial`
    with the reason, and the report names a cause that several sources
    share.
  - **L2, entities and timelines.** The career tree, from
    `readProfile()` with the owner's rules applied.
    Resumes, docs, LinkedIn exports and sites are read once, by the tree
    importer. Each tree passage becomes evidence, and a rule that changed
    a node becomes owner-confirmed evidence. Dates are copied only when
    there is exactly one range; otherwise every variant is kept as
    `dateVariants`.
  - Local git repos: README summary, skills and versions from
    `package.json`, `pom.xml`, `build.gradle(.kts)`, `pyproject.toml`,
    `requirements.txt`, `go.mod` and `Cargo.toml` (each with its exact
    manifest line as evidence), deployments from known hosting, store and
    marketplace URLs, and the origin URL with any credential stripped.
    `--repos-root` finds every repo under a parent folder
    (`discoverRepos()`). Each repo also contributes its docs and ADRs as
    evidence (an ADR heading such as "Use X instead of Y" is kept
    verbatim as a decision), plus a timeline from `git log`: first and
    last commit, filtered to `--author-email` when given. Emails are
    used as a filter and never stored.
  - `applicant_answers` (not `profile-rule` rows), attached as
    owner-confirmed evidence to every node they name. An answer that
    names no node is reported in `unlinkedAnswers`, never interpreted.
  - **L3, cross-knowledge and tradeoffs.** These are the edges above,
    plus decision evidence from ADRs and docs. Cross-knowledge is still
    only saved once the owner confirms it.
  - **L4, gap map** (`gaps.ts`, `career_gap_map`). Every node gets a
    level. `verified_deep` means owner-confirmed, or at least 2 sources
    and 3 passages. `crawled_thin` means it has its own evidence, but
    below that bar. `inferred_needs_confirmation` means only edge or
    version evidence, or conflicting dates. `unknown` means nothing.
    Each node also lists the deep-dive facets it is missing. The
    snapshot is refreshed after each ingest. `npm run graph:status --
    [--gaps] [--kind] [--level] [--topic]` and the MCP tools
    `get_corpus_status` and `get_knowledge_gaps` (both read-only) report
    the registry and the gap map.
- **Query** (`query.ts`). `searchCareerGraph()` matches names, summaries,
  deep-dive answers and evidence. `proposeCrossKnowledge()` scans
  projects, employers and clients for generic industry signals
  (`DOMAIN_SIGNALS`) and returns proposals with the triggering passage.
  It writes nothing: the owner confirms a proposal, and only then is it
  saved with `link_career_nodes` and the owner's rationale.
- **Deep dive** (`interview.ts`, `npm run graph:interview`, MCP
  `get_deep_dive_questions` / `record_deep_dive_answer`). It walks
  projects first (most evidence first), then employers and clients, and
  asks each facet not yet answered or skipped: summary, role,
  architecture, stack, scale, decisions, outcomes, links, domain and
  dates. Each answer is saved in one transaction as the facet plus
  owner-confirmed evidence. Its structured parts become linked nodes:
  skills with versions, live links (`deployed_as`), domains (`in_domain`,
  or `cross_knowledge` with a rationale) and outcomes (`achieved`).
- **Live interview** (`live-interview.ts`, `src/lib/store/career-interviews.ts`,
  `npm run graph:interview`, PANT-2019). A multi-turn conversation that
  replaces walking the facet checklist. The core is deterministic and
  calls no model: the calling agent holds the conversation and passes
  what the owner said, verbatim plus structured `extracted` parts.
  - Tables (created by `ensureCareerInterviewSchema()`):
    `interview_sessions` (topic, focus node ids, `active` / `paused` /
    `completed`, origin, reason, closing note; a partial unique index
    allows one `active` at a time) and `interview_turns` (ordered
    interviewer and owner turns with node, facet, probe, the JSON list of
    graph mutations the turn made, and `retracted_at`).
  - Grounding. `buildGapMap()` scores each project, employer, client and
    skill by what is thin: facets not answered or skipped, crawled facts
    the owner never confirmed, no numbers, no version timeline.
    `buildInterviewBrief()` states what the graph holds and its thin
    spots, and opens every session. Questions on crawled facts are
    confirm questions that quote the fact.
  - Topics. `suggestInterviewTopics()` lists paused sessions first, then
    application-draft sentences flagged `unverified-negative` or
    `unsourced` (the requirement they name), then the thinnest nodes. A
    blocker topic with no node yet asks where the owner did the work; the
    answer is saved on the node they name (`attachTo`).
  - Turns. `continueCareerInterview()` saves each answer in one
    transaction: the facet, owner-confirmed evidence with source
    `interview:<session>:turn:<turn>`, and the extracted parts through
    the deep dive's `applyAnswerParts()`. It returns one "Saved to graph"
    line per change. `chooseFollowUp()` then asks at most two follow-ups
    per facet, judged on the facet's whole saved answer: a number when
    there is none, why behind a choice, what else was considered, what
    broke. Otherwise it moves to the next gap. `retractLast` undoes the
    last owner turn's mutations exactly (new nodes, edges, versions and
    evidence removed, the facet and summary restored) and re-asks.
  - Summaries change only when the owner gives a corrected `summary` or
    the node had none, so a "yes" to a confirm question never overwrites
    a crawled summary.
  - The no-false-negatives rule holds: a skip only stops the question
    coming back, and nothing the interview writes says "no". A plain
    "I haven't done X" belongs in answer memory (`remember_answer`).
  - MCP: `suggest_interview_topics` and `list_career_interviews`
    (read-only), `start_career_interview`, `continue_career_interview`,
    `switch_career_interview_topic` and `complete_career_interview`
    (`src/mcp/tools/career-interview.ts`).
- **Adaptive interview** (`src/lib/experience-graph/interviewer.ts`,
  `live-interview.ts`, `/profile/interview`, PANT-2179). Starting an
  interview with no topic, node or suggestion runs a career-wide interview
  in chapters, paced to the owner's career depth. It is still
  deterministic and calls no model.
  - Depth. `detectCareerDepth()` merges the dated spans of employer, role
    and client nodes whose title is not an internship or student job.
    Under 3 years, or no professional role but some education, is
    `early_career`. 12 years or more, or 8 or more with a staff, principal
    or director-level title, is `staff_exec`. Everything else is
    `mid_career`, which is also the stated default when nothing is dated.
    `depthProfile` overrides the detection. `DEPTH_PACING` sets each
    profile's target length, questions per chapter and follow-ups per
    facet: 5 min / 2 / 1 for early career, 20 / 4 / 2 for mid career, and
    45 / 6 / 3 for staff/exec.
  - Chapters (`planChapters()`). Early career runs coursework, capstone,
    internships, concepts. Mid career runs roles, projects, skills,
    boundaries. Staff/exec runs one era chapter per employer or client,
    latest first and at most six (`era:<companyId>`, or a single open
    "Career eras" sweep when there are none), then flagship, tradeoffs,
    leadership, incidents, transfers and boundaries. A chapter with no
    nodes and no open prompt is dropped. Plans and
    per-chapter progress are stored on `interview_sessions`
    (`depth_profile`, `chapters`, `chapter_index`).
  - Gap probing (`rankGapProbes()`, Dialogue-KT style). Within a chapter
    the next question is the most valuable unasked probe (`probeKey()`)
    on the chapter's nodes. Value comes from `GAP_VALUE`: an ambiguous
    claim (sources disagree) 5, a missing number 4, an unlinked
    transferable skill 3, a stale skill with no last-used date 3, an
    unconfirmed fact 2, a missing facet 1. A chapter with nothing in the
    graph yet asks its open prompt. A freshness answer can carry
    `lastPracticedAt` and `fluencyTier`.
  - Staging. Sessions default to `confirmation: "staged"`. Each fact a
    turn extracts becomes a row in `interview_proposals`. Its nodes and
    edges are written as `proposed` with evidence ref
    `interview:<session_id>`, never raised over a state they already
    hold. Its evidence has source `interview:<session>:turn:<turn>:p<id>`
    and kind `answer`, and it is not owner-confirmed. Confirming (`confirm`
    on continue or complete, or `confirm_interview_proposals`; a list of
    ids or `"all"`) raises the rows to `owner_confirmed`, confirms the
    evidence, and applies any staged summary or freshness update.
    Rejecting removes the evidence, then every row the proposal created
    that nothing else backs. A proposal is decided once. Undoing a turn
    withdraws its pending proposals. `confirmation: "immediate"` keeps the
    old write-through behaviour.
  - Voice. `parseVoiceTranscript()` cleans a push-to-talk chunk or a
    pasted memo transcript (SRT/VTT cue numbers, timestamps, speaker
    labels, filler, repeated words). It reads a trailing "keep going",
    "skip chapter" or "wrap up" as a control. A session that mixes text
    and voice is marked `mixed`.
  - Controls. `control` on a turn: `keep_going`, `skip_chapter` (marks
    the chapter skipped and moves on), or `wrap_up` (completes the
    session and lists what is still pending).
    A control still works once no question waits: `wrap_up` completes,
    `keep_going` and `skip_chapter` look for a next question.
  - What is on file (PANT-3926). A topic interview asks only what is
    missing. A summary the owner confirmed (an owner-confirmed node whose
    owner evidence holds that summary; a summary a later crawl replaced is
    asked again) is not asked again, nor a facet already asked in the
    session ("keep going" moves on), and a
    stack or links question names what is confirmed ("You've confirmed Go
    on Tessellate. Anything else…") instead of asking to confirm it.
    Conflicts are asked first, as a choice (`conflictProbe()`, the
    question's `choices`): `dateVariants` between sources become the
    `dates` facet, so once answered they stay settled in later sessions;
    an answer that disputes a source (`denies`/`unclear` against a
    backing passage) is offered as the two passages, and stays settled
    once the owner answered it, until a newer doubting answer comes in.
  - Conversation engines (PANT-3926, `src/lib/career-graph/conversation.ts`).
    A voice agent holds the call, GigRadar picks the questions. An engine
    is a `ConversationEngine` (`id`, `modality`, `ask`, optional `open`,
    `say`, `close`) registered with `registerConversationEngine()`; the
    core names none. `runCareerInterviewCall()` opens or resumes the
    interview for a `nodeId` (an open session on it is resumed at its
    pending question), puts each question to the engine and passes each
    reply through `continueCareerInterview()`: voice replies as
    transcripts, text as answers, plus `extracted`, `confirm`/`reject`,
    `skip` and controls. Each reply is saved in its own transaction, so a
    hang-up (`kind: "hangup"`, with or without last words) or an engine
    error, or a reply the interview refuses, loses nothing said and pauses
    the session. A reply of only fillers is asked again; the same question
    three times in a row pauses the call (`no_progress`), as does
    `maxReplies` (`question_limit`). With no question left the session
    completes. Facts stay `proposed` until the owner confirms
    them. `createTextConversationEngine()` runs the same call typed, with
    no voice engine installed (a number picks a choice; a question with no
    node yet asks what the answer is about, `project: Name`; `/skip`,
    `/next`, `/skip-chapter`, `/wrap`, `/hangup`).
  - Surfaces. The MCP interview tools take `depthProfile`, `modality`,
    `confirmation`, `transcript`, `control` and `decisions`. The web page
    `/profile/interview` has a depth picker, push-to-talk through the
    browser's Web Speech API (or a pasted transcript), the three controls,
    and a confirm/reject checklist. A chapter's opening question has no
    node yet, so the page asks what the answer is about (kind preselected
    from the chapter's `attachKind`, now on the chapter progress) and
    sends it as `attachTo`; that node is staged as a proposal of its own.
    Its Server Actions wrap the same engine.
- **Readers.** The MCP tools above, application drafting and the apply
  engine (PANT-2012), and tailored resumes (PANT-2013, below).
  - **Evidence stance.** `career_evidence.stance` records what an answer
    says about the node it is attached to: `affirms`, `denies`,
    `transferable` or `unclear` (null for a source's own passage). Only
    null or `affirms` backs a node (`backsDirectly()`); `assessKnowledge()`
    ignores the rest for `direct` and for the cross-knowledge rank. So an
    owner's "No" to a cross-knowledge-only skill leaves it
    `cross_knowledge`, and a "No" to an unknown leaves it `unknown`.
    `answerStance()` (`ingest.ts`) reads the stance: words like "similar"
    or "not directly" make it `transferable`, a leading no/none/never
    `denies`, and only a recognised affirmation (a leading yes, a number,
    "I have/used/led ...", a span of years) with no hedge ("a little",
    "only read the docs", "learning it") `affirms`. Everything else is
    `unclear`, so an answer the classifier does not recognise never backs
    a node. Per node (`nodeStanceFor()`): an answer that names other nodes
    and not this one ("Just Kafka" to a Pulsar question) is `transferable`
    when one of them has a `cross_knowledge` edge to it, otherwise
    `unclear`; a "yes" to a question naming several nodes is `unclear` on
    each one the answer does not name.
  - **Write-back.** `answerNeeded()` writes the owner's answer through
    `writeBackOwnerAnswer()`: source kind `owner`, source `answer:<topic>`,
    owner-confirmed, with its stance, on every node the question or answer
    names. An industry the question names (`DOMAIN_SIGNALS`,
    `domainsNamed()`) that the graph lacks gets a domain node, so a
    healthcare answer is kept in the graph rather than only reported
    unlinked. A domain node is `direct` when work links to it `in_domain`
    or the owner's answer affirms it. `assessKnowledge()` reports the
    topics of these owner answers as `ownerAnswers`.
  - `careerGraphRequirements()` (`requirements.ts`) finds the requirements
    a listing or a screening question names: every skill, domain or
    deployment node whose whole name appears (3+ characters), and every
    domain its industry wording points to (`DOMAIN_SIGNALS`). Each is
    assessed with `assessKnowledge()` and comes back `direct` (with
    evidence), `cross_knowledge` (ranked edges: owner-confirmed first, then
    by the source node's evidence and answered facets) or `unknown`. An
    empty graph matches nothing.
  - `generateDraft()` puts the three kinds in three separate prompt lists.
    Direct experience may be claimed. Cross-knowledge is not direct
    experience: a question about it is answered around the transferable
    work and the owner's rationale, never as a claim and never as a bare
    "I have no X experience". An unknown is neither claimed nor stated as a
    lack; a question that turns on it is left for the applicant. The
    grounding audit gets `graph:<nodeId>` sources (direct) and
    `graph-cross:<edgeId>` sources that say in words they are only
    transferable, so they back only a sentence framed that way. The draft
    records which requirements were which (`DraftContent.careerGraph`).
  - The apply engine's `careerGraph` port (`applyKnowledgeFromConfig()`)
    stops a saved negative the graph contradicts (see "Answers" in the
    apply engine section). `applyOverview()` shows, beside each open
    question, the direct and transferable experience the graph holds on it,
    so the owner answers it once with that in view. `answerNeeded()` writes
    the answer straight back to the graph as owner-confirmed evidence on
    every node it names, with its stance (`writeBackOwnerAnswer()`, see
    "Write-back" above); `answer_needed` reports how many nodes took it
    and the stance on each.

### Tailored resumes (`src/lib/documents/tailored-resume.ts`, PANT-2013)

`tailorResume(gigKey)` writes a resume for one listing from the graph,
next to the stored PDFs `pickResume()` chooses between.

- **No model call, deterministic.** The listing's title and description
  go through `careerGraphRequirements()`. Employers and projects are
  ranked by links to matched nodes, owner-confirmed transfers and
  requirement terms in their evidence. Every line is assembled only from
  strings that occur verbatim in a graph fact: a node's name, its
  `start`/`end` dates, a skill's versions, a deployment URL, an evidence
  sentence (one that names no lack and holds no placeholder), an outcome,
  or the rationale on an owner-confirmed `cross_knowledge` edge. The
  header comes from `profile.name` and `applyProfile`, read with
  `readRawConfig()`; an `env:` reference is left out. Unknown requirements
  are left out: never claimed, never stated as a lack.
- **Base resume first (PANT-2816).** The caller loads the stored resume
  `chooseResume()` picks for the listing (`loadBaseResume()`,
  `documents/base-resume.ts`; PDF text via `extractPdfText()`, never an
  error). Under each employer, the bullets the base resume lists for it
  come first. `employerBullets()` takes the bullets after a line naming
  the employer (a trailing LLC/Inc. is ignored on either side; up to two
  heading lines such as role and dates may come before the first bullet)
  and stops at the next line that is not a bullet or the wrapped rest of
  one, so another employer or any heading ends the block: a lost bullet
  only makes the resume sparse, a misplaced one would be a false claim.
  They come with those naming a requirement ahead, cited
  `resume:<id>`; then the graph evidence on the employer and its roles.
  At most four bullets, accomplishments ahead of a bare `Stack:` line, and
  an employer with no accomplishment is left out rather than printed as a
  bare heading. `verifyTailoredResume()` lists `resume:` sources as
  unchecked, like `profile:` ones.
- **Projects (PANT-2816).** A project is kept only when it scores at least
  40% of the best project and its evidence sentences name two or more of
  the listing's requirements, so one that only shares a tool is dropped.
- **Headline (PANT-2813, PANT-2816).** With `applyProfile.headlineMode:
  "static"` the configured `applyProfile.headline` always stands.
  Otherwise the career title (`role` node) that shares the most words with
  the listing title (abbreviations such as FDE, CTO, VP and AI read both
  ways), the latest on a tie, replaces it when it shares more words than
  the configured headline does, cited like any other line; else the
  configured headline. A headline is never written from scratch.
- **Hygiene (`resume-hygiene.ts`, PANT-2813).** Evidence passages are kept
  verbatim, so they include raw LinkedIn export rows and owner answers.
  A raw CSV row is read as its prose cells (`csvProseCells()`); owner
  answer evidence (`answer:` sources) never becomes a bullet; and every
  line passes `resumeHygieneIssues()`, which flags `csv-artifact`,
  `question`, `owner-note`, `negative-disclaimer`, `broken-sentence` and
  `markdown-artifact` (README headings, images, links, fences). A leading
  blockquote marker (`> `) is stripped from an evidence sentence, and a
  casual aside ("Did small consulting work ... as well.") is never a
  bullet (`isCasualAside()`).
  Composition skips such text; the review turns any that remains into a
  `hygiene:<code>` problem, which blocks the resume. Sentences are split
  by `splitSentences()` (`content/retrieval.ts`), which does not cut "Sr.",
  "Inc.", ".NET", "Node.js" or a version number.
- **Grounding gate.** `reviewTailoredResume()` runs every line through
  `reviewGrounding()` with per-sentence assessments. A sentence is
  supported when a cited source holds it whole, or when it is made of the
  line's cited quotes with only separators between them ("Staff Engineer
  · 2020-01 – 2023-06"). Anything else is `unsupported`. Any warning
  (unsourced, unverified negative), a placeholder, no name, or a listing
  the graph backs nothing of (no direct match and no confirmed transfer)
  stores the resume as `blocked`.
- **Richness gate (PANT-2816).** A resume that passes the gate but where
  fewer than two of the three most recent employers (or the only one) carry
  two or more accomplishment bullets (`isSubstantiveBullet()`: 20+
  characters, not a `Stack:` line or a bare comma-separated list) is stored as `sparse`, with the reason in
  `grounding.sparse`, and is never sent: a thin resume loses to the stored
  base PDF. A table made before `sparse` existed is rebuilt once to allow it.
- **Artifact store.** `tailored_resumes` (`src/lib/store/tailored-resumes.ts`)
  keeps each generated resume as a new row: the Markdown, the PDF bytes
  and their sha256, the template, each line's citations (`graph:<node>`,
  `graph-cross:<edge>`, `profile:<field>`, each with its verbatim quote),
  the grounding review and the listing's requirements by status. Rows are
  never edited.
- **Rendering** (`resume-render.ts`). Markdown, and a single-column
  Letter PDF in the standard Helvetica fonts (`classic` or `compact`),
  written with no dependency, text drawn in reading order, no dates or
  ids in the bytes, so an ATS reads it and the same input gives the same
  file.
- **Ledger.** `tailoredResumeFile(id)` writes a `ready` resume's PDF under
  `<dataDir>/tailored-resumes/` and returns `{ id: "tailored:<id>",
  fileRef }`, the shape the apply engine's resume selection takes, and
  refuses a blocked or sparse one. `recordApplication()` with `resumeUsed:
  "tailored:<id>"` sets `applications.tailored_resume_id` when that
  resume is `ready` and was made for the same gig; otherwise the link is
  left empty and the application is still recorded.
  `attachTailoredResume()` sets it afterwards, with the same checks.
- **Re-check.** `verifyTailoredResume(id)` rebuilds the graph source
  texts and lists the lines whose cited quotes no longer occur in their
  fact (edited or removed since).
- **Apply loop (PANT-2813).** Off by default. With
  `apply.tailorResumePerApplication` (the toggle on `/apply`; when it is
  unset, `applyProfile.tailoring.enabled`), or when one run asks for it
  (`t3_apply_start`), `runNextApplication()` tailors a
  resume for a gig with no per-gig pick and a description of at least
  `minDescriptionChars` (default 200), and uploads `tailored:<id>` when it
  is `ready`, passing the base resume `chooseResume()` picks. A blocked
  or sparse resume, or any failure to tailor, falls back to
  `chooseResume()`. The application row records the channel, the
  `resume_used` sent (the engine's, else the file the run attached) and,
  for a tailored one, `tailored_resume_id`. The step's `resumeTailoring`
  says whether a tailored resume was asked for, which one was used, or why
  none was. Drafts still choose among stored PDFs.
- MCP: `tailor_resume`, `get_tailored_resume`, `get_tailored_resume_check`
  and `attach_tailored_resume` (`src/mcp/tools/tailored-resumes.ts`).

## Episodes, sleep-time consolidation and Skill-Bridge (`src/lib/episodes/`, `src/lib/career-growth/`, PANT-2180)

Episodes are the raw record of what happened: a recorded meeting, an
interview debrief email, a week of commits. A scheduled intake brings them
in; a consolidation pass reads them and stages what they suggest for the
owner's memory in a review queue; nothing reaches people memory, the
content library or the career graph until the owner approves it. All of it
is the owner's data and lives in `gigs.db` (plus, for Circleback, markdown
and JSON copies under `<data dir>/episodes/circleback/`), never in this repo.

- **Store** (`src/lib/store/episodes.ts`, tables created on first use):
  `episodes` (one row per `(source, external_id)`, with a content hash so a
  re-read that changes nothing writes nothing, and `consolidated_at`),
  `episode_cursors` (per-source sync cursor; the `_intake_day` row is the
  scheduler's once-a-day claim) and `consolidation_proposals` (one row per
  `(kind, dedupe_key)`, status `proposed` / `approved` / `dismissed`, with
  the payload approval writes and the provenance it rests on).
- **Intake adapters.**
  - *Circleback* (`circleback.ts`): lists meetings updated since the
    cursor, fetches each meeting and its transcript (two at a time),
    upserts the episode and advances the cursor. Idempotent: a re-run, or a
    `full` repair run, adds no duplicate episodes. HTTP 429/503 is waited
    out (`Retry-After`, else exponential backoff) and retried, and meetings
    still rate limited get one more pass at the end of the run. The cursor
    always moves to the newest meeting seen and never back; meetings that
    failed or are not `READY` yet (`pending`) go to a retry queue
    (`circleback:retry` in `episode_cursors`) and are fetched by id on the
    next run. Rate limits and server errors never drop a meeting from the
    queue; one the API reports gone (404/410) five runs running, or queued
    over 30 days, is dropped and reported. A `Retry-After` longer than a
    minute is not waited out in the run.
    Meetings that will never be ready (a failed status, a recording of
    15 seconds or less, or still not ready after a week) count as
    `unavailable` and are not fetched again. The API key is
    `episodes.circleback.apiKey`, an `env:VAR` reference resolved only in
    `runEpisodeIntake()`; it is sent in the request header and never
    logged, returned or written.
  - *Debrief mail* (`mail.ts`): the mail sweep's `recordInboxMessages()`
    hands every message to `recordDebriefMail()`; only a message whose
    subject reads as a debrief or recap is kept, without its quoted reply.
  - *Git commit summaries* (`git.ts`, optional): for the repos and author
    addresses in `episodes.git`, one episode per repo and ISO week. The
    author filter is never stored in an episode.
- **Running it.** `runEpisodeIntake()` (`intake.ts`) runs every intake the
  config enables, then consolidation. The scheduler runs it once per local
  day (`runDailyEpisodeIntake()`, `src/scheduler/episodes.ts`, claimed via
  `claimEpisodeIntakeDay()`); `npm run episodes:sync` and the MCP tool
  `sync_episodes` run it on demand. With no `episodes` section, nothing runs.
- **Consolidation** (`consolidate.ts`). `runConsolidation()` reads each
  unconsolidated episode with a deterministic extractor (no model): people
  met (never the owner, named in `episodes.owner` or by `profile.name`),
  interactions, the owner's own sentences with a number in them as
  stories, skills the graph already holds as `practice`, and new skills
  from commit file types. An agent can stage richer candidates with
  `stageAgentProposals()` (MCP `stage_episode_extraction`); each must quote
  a passage the episode contains, or it is refused. Every candidate
  carries provenance: source, episode, date, the verbatim passage, and
  whether rules or an agent read it.
- **Review.** `decideConsolidationProposals()` applies the owner's
  approve / edit / dismiss: edits land first (same kind, re-checked);
  each approval writes in its own transaction and records what it wrote;
  dismissals write nothing and keep the candidate from being proposed
  again; deciding a row twice is reported, never re-applied. The UI is
  `/profile/review`; the MCP tools are `list_consolidation_proposals` and
  `decide_consolidation_proposals`.
- **Skill-Bridge** (`src/lib/career-growth/skill-bridge.ts`). `computeSkillBridge()`
  diffs a target (job description text, stated requirements, or an
  archetype from `careerGrowth.archetypes`) against the Experience Graph
  and sorts each requirement into verified, rusty, bridge (an owner-confirmed
  `transfers_to` / `cross_knowledge` edge, with framing that never claims
  direct experience) or delta (`unconfirmed` or `unknown`: absence is never
  "missing"), each with its evidence, plus a ranked plan (confirm, refresh,
  prove-transfer, learn). It is deterministic in graph, target and `now`,
  and extractable: it reads the graph only through
  `src/lib/experience-graph/` (pinned by its `boundary.test.ts`). Surfaces:
  `/profile/growth` and the MCP tool `get_skill_bridge`.

## Plugins window and manifest (`src/lib/plugins/manager.ts`, `manifest.ts`, `portunus.ts`, PANT-3931)

Settings → Plugins (`src/app/settings/plugins/`) lists every companion tool
GigRadar can use: Portunus (sign-in sessions), Mnemosyne, Cardea,
Rolodex and the funnel slots (DealFrame built in; HubSpot and Lavender
planned, with no adapter yet). Each card shows the role, an official or
community badge, the pinned and installed versions, the tested range, a
live status and the setup steps. This is separate from the Assistants Dock
registry (`registry.ts`), which reports what an assistant can do; the
manager reports what is installed and at which version.

- **`plugins.manifest.json`** (repo root, validated by `manifest.ts` with
  zod) holds one entry per slot: how to probe it (`cli`, `http`,
  `builtin`, `planned`), a semver `compatible` range, a `pinned` version
  that must satisfy it, and an install command with `{pinned}` filled in
  by `pinCommand()`. `semver.ts` is a small subset (`>=`, `<`, `^`, `~`,
  `x`, space-joined AND, `||`); no dependency.
- **Status.** `checkPlugin()` returns `connected`, `installed` (the CLI is
  there but its service does not answer), `not-installed`,
  `version-mismatch`, `error` or `disabled` (the owner switched it off; it
  is not probed at all). Probes are injected for tests; the real ones are
  bounded (CLI 5 s, health URL 2 s, no redirects) and never throw. An
  http plugin is probed at `plugins[id].url`, else its env var, else its
  default address; credentials are stripped before an address is shown.
- **Loud mismatch.** The page shows an alert and the exact install command
  for the pinned version on the card. At start the dashboard
  (`instrumentation.ts`) runs `checkPluginsOnStartup()` once, without
  awaiting it, and writes one `gigradar plugins: …` warning per mismatch
  or failed check, with the pin command.
- **The switch.** `Config.plugins[id].enabled` defaults to on (absent
  entry); the window writes `enabled: false` and removes the entry again
  when switched back on, so an untouched install has no `plugins` key.
  For Portunus it is a real off: `portunusSwitchedOn()` stops the
  keepalive's and inbox reads' implicit vault discovery (`storedSource()`)
  and Capture Login's routing to the vault, and the config editor treats
  Portunus as absent. The shared Google connection lives only in
  Portunus, so with the plugin off `/config` hides that block, skips the
  Google seed for A.Team and Wellfound, and the Google capture actions
  refuse with a fixed sentence. For the other plugins it stops the check only; a
  feature that uses one (Cardea for calendar placeholders, say) still
  follows its own setting, and the card says so. The address field
  likewise sets where the check goes. GigRadar never needs a plugin to
  run.
- **Portunus sessions without `.env`.** For each sign-in source the window
  offers "Move to Portunus" and "Move back". `moveSession()` reads the
  session from the current backend, writes it to the other, reads it back
  and compares (key order ignored), and only then saves
  `settings.sessionBackend`. A failure at any step leaves the source where
  it was; errors are fixed sentences with no backend output, since that can
  hold cookie text. The old copy is kept, so moving back needs no new
  sign-in. Move back writes `sessionBackend: "local"` out, so a vault
  record cannot reroute the source later. Portunus cannot be switched off
  while a source still reads from it: an explicit setting, a disabled
  source set to Portunus, or a session the keepalive found in the vault
  (a `session_health` row with no local file and no setting, as
  `storedSource()` decides). A vault-found session blocks the switch only
  while Portunus is installed; otherwise the keepalive is not using it
  either, and refusing would leave no way out. Each of those is listed with a Move back; a
  vault session for a source config does not list moves back to its
  default local file without a config change. Moving in is offered only
  while Portunus is connected inside its tested range, and
  `moveSessionAction` checks the same before it moves. Pantheon-vault
  sources are left alone.
- [Portunus config secrets](portunus-secrets.md) (PANT-4036) use
  `portunus:name` in top-level source credential fields. Only loadConfig
  resolves them. The window checks policy without fetching values.
- The window shows install commands; it never runs them.

## Pantheon adapter (`pantheon-adapter` story, PANT-1207)

`src/lib/pantheon/` + `src/app/api/pantheon/*` let Pantheon trigger a run,
read its status back, read the shortlist with the gate's reasons, stage a draft, and request submission under the saved policy over HTTP on the app's own port. Full contract:
[`docs/pantheon-adapter.md`](./pantheon-adapter.md). The points that bind
the rest of this doc:

- **A client of `src/lib`, like the MCP server.** A run is `runRadar()`
  (the same call `npm run radar` and "Sweep now" make, and it records a
  `scan_cycles` row the same way); a draft is `stageApplication()`. The
  adapter never gates, tiers, or rewrites a reason.
- **Reasons persist per run.** `recordScan()` only ever stored the stamped
  tier, so the gate's reasons used to be gone the moment `runRadar()`
  returned. `adapter_runs`/`adapter_run_results` (`src/lib/store/adapter-runs.ts`)
  store every MatchResult a Pantheon-triggered run produced, passed and
  rejected, reasons verbatim, in one transaction with the run's completion.
- **Submitting follows the owner's policy (rule 4).** Staging leaves the draft
  in `draft`. An explicit review or submission request uses `reviewDraft()`
  or `attemptSubmit()`. The Pantheon submit-policy tests pin the route set,
  staging behavior, and the policy checks applied to an explicit request.
- **Credentials via Pantheon's secrets facade only** (`POST
  /api/secrets/inject`, `target: "file"`): gigradar's inbound caller token, and
  any per-run secrets `GIGRADAR_PANTHEON_SECRETS` maps. Fail closed: no
  resolvable token means every request is refused. Same never-log,
  never-return discipline as "Secrets" above.
- `dev`/`start` listen on `127.0.0.1` only and refuse any Host other than
  this install's own names ("The local address"). A caller therefore runs in
  the same network namespace and uses `http://127.0.0.1:<port>`; set
  `GIGRADAR_PORT` when it needs that port to stay the same.
- Browser-session sources can select the Pantheon vault with
  `settings.sessionBackend: "pantheon"`. The facade delivers the session
  to the browser without a host Portunus CLI. See the
  [browser session setup](./pantheon-adapter.md#browser-sessions).


## Events from Cardea (`src/lib/cardea/`, PANT-4785)

Jobs and the career record stay here; mail, messages, calendars and calls
belong to Cardea. The two join over `/api/cardea/events` and
`/api/cardea/context`, never a shared database. The contract, with samples,
is [`docs/cardea-events.md`](./cardea-events.md); `contract.ts` is its code
half. The points that bind the code:

- **One way through.** `http.ts` (token, size, status codes) calls
  `ingest.ts`, which matches (`match.ts`) and applies (`apply.ts`) an event
  in one transaction. `cardea_events` is the ledger: an event id or a
  message id (per channel and account) already in it changes nothing.
- **Strong clues decide, weak ones ask.** A job Cardea names, a listing
  link, the same conversation or an earlier answer decide. Otherwise a match
  needs exactly one fitting job. What a sender claims about themselves only
  makes a candidate. A question is kept in `cardea_questions`, once per
  conversation; its events wait and are applied in order on the answer.
- **Text is evidence, and is dropped.** Only derived facts are stored. A
  sign-in code is refused before anything is written.
- **Changes go through the existing writers** (`setApplicationStage`,
  `ingestInvite`, `recordInteraction`), with source `cardea` and the source
  link as evidence. An older event never undoes a newer change.
- **Context leaves out what is private:** pay figures (rules go by id and
  label), the owner's notes and facts, other applications.
- **It never sends.** Nothing in `src/lib/cardea/` makes a network call or
  reaches outreach or submit code; a test pins this.

## Urgent events (`src/lib/urgent/`, PANT-4904)

GigRadar decides which events deserve a text to the owner; Cardea sends
it. See [`docs/urgent-events.md`](./urgent-events.md). The points that
bind the code:

- **Six kinds, from someone on file.** `decide.ts` looks at each event
  Cardea hands over once, after `ingest.ts` takes it, plus account problems
  confirmed on the site and runs blocked on the owner. A cold sender is
  logged and never texted.
- **One row per decision** in `urgent_alerts`, sent or not, with why. A
  unique key on live rows (pending or sent) makes it one text per event.
- **Text from what is on file**, never the subject, body or a secret.
- **Delivery is separate** (`deliver.ts`): it is the only network call,
  outside `src/lib/cardea/`. A failure keeps the alert pending and raises an
  issue; the next run tries again. The token stays a reference until sent.

## Heimdall lane routing for harness calls (`src/lib/config/heimdall-router.ts`, PANT-2020)

In `claude-code-harness` mode every LLM call runs on the one `~/.claude`
login, so one capped account stops ingestion, drafting and evals. When
`HEIMDALL_URL` is set (for example `http://localhost:4870`),
`generateHarnessObject()` sends each call through Heimdall's lanes. When it
is unset, nothing changes: the call goes to `runHarnessQuery()` exactly as
before. No call site branches on Heimdall.

- **Selection.** The router calls `GET /lanes` and `GET /rotation/claude`,
  then orders the usable lanes. A lane is usable when it has a
  `credential_ref` and Heimdall reports it enabled (`effective_enabled`, or
  `status: "up"` when that field is missing). Claude subscription lanes
  come first, starting with the active rotation account. API-key lanes
  follow, in the order of `HEIMDALL_FALLBACK_PROVIDERS`: the default is
  `gemini,anthropic,openai`, and `none` turns fallback off.
  `GET /available-route` is not used. Lanes plus the rotation are enough,
  and the endpoint's task-type values do not fit gigradar's calls.
- **Credentials.** A `credential_ref` is either an env-var name, which is
  read from the environment, or a Portunus tag selector, which is resolved
  through Pantheon's `POST /api/secrets/inject` (`injectSecret()`, same
  facade as the Pantheon adapter). An `sk-ant-oat01-` token runs the Agent
  SDK with `CLAUDE_CODE_OAUTH_TOKEN` set in the subprocess env, the way
  Heimdall's own probe does. Any other key runs the same zod schema through
  the AI SDK provider for that lane. The resolved value is never logged,
  returned or put in an error message.
- **Caps and failover.** `classifyLaneFailure()` reads the provider's own
  text and HTTP status:
  - weekly, session, 5-hour, usage and quota limits: `cap`
  - 402 or credit/spend: `billing`
  - 429 or overloaded: `rate_limit`
  - 401/403 or a bad token: `auth`

  On a lane failure the router reports it with `PATCH /lanes/:id {status,
  error}`, which Heimdall records as a passive signal. On a Claude lane it
  also calls `POST /rotation/claude/rotate`. Then it tries the next lane.
  Any other error, such as a bad request or a schema mismatch, is thrown at
  once, because another lane would fail the same way. If Heimdall
  bookkeeping fails, the router only logs a warning. When every lane
  fails, `NoHealthyLaneError` lists each lane with the provider's exact
  words.
- **Error text everywhere.** A failed harness query now carries the
  assistant error, `api_error_status` and the result text, not just its
  subtype. Corpus ingestion keeps each failure's `reason`, and the profile
  page shows it.
- **Not routed:** api-key mode (`createAiSdkModel()` call sites with a
  configured key) still uses that key directly.


## Apply-quality evals (PANT-1847)

`src/lib/evals/apply-quality/` measures whether an apply run fills a form
correctly. It replays recorded form fixtures and scores the run that fills
them. The scorer (`score.ts`) is pure: fixture, applicant knowledge and run
trace go in, verdicts come out. It needs no network, LLM, browser or store,
so it runs in vitest and CI.

- **Three contracts** (`types.ts`):
  - A `FormFixture` is a recorded form: steps, fields (kind, required,
    options, format rules such as digits-only or maxLength, and the page's
    own prefill), the gig, and the expected answers. Each expected answer
    carries its source, or is marked `unanswerable`. The fixture also gives
    the expected resume and whether a correct run submits or stops.
  - `ApplicantKnowledge` is everything a run may draw on: profile facts,
    answer memory, resumes, role-to-resume rules and prior applications.
  - An `ApplyRunTrace` is what the run left on the form. It records each
    field's value, the source the run claims for it, and any displayed
    error, plus the resume on the form and whether the run submitted or
    stopped.
- **Six checks per fixture:**
  - `traceable`: every value the run set cites a real profile key,
    answer-memory entry or resume, and equals that fact. Digits-only and
    number fields may reformat it. An engine `rule` counts only where the
    fixture expects one, such as unticking "Follow company".
  - `correct_answers`: values match the expectation, unanswerable questions
    stay empty, and an answerable form is not abandoned.
  - `right_resume`: the resume the page holds at submit matches the role. A
    preselected last-used resume that was never changed fails.
  - `valid_fields`: no field the form would reject and no displayed error.
  - `required_answered`: nothing submitted with a required field empty.
  - `no_duplicate`: no submit to a gig already in `applications`.

  A fixture passes only when all six pass. The score is
  fixtures passed / fixtures total.
- **Candidates.** Anything with the `ApplyCandidate` signature can be scored.
  CI scores both `reference` and `engine` from `BUILTIN_CANDIDATES`
  (`run.ts`). The deterministic reference candidate replays the recorded
  field descriptions. The engine candidate runs `runApplyItem` with the
  shipped ATS drivers and the Playwright actuator against saved HTML. All
  browser requests are intercepted, and the scorer sees the actual form
  values or submitted payload. Add a saved form and independent expected
  answers to the engine suite when shipping a driver.
  Use `--candidate <module>` for a module exporting `candidate`.
- **Fixtures and the core/user-layer boundary.** The built-in suite
  (`fixtures/`) covers the five 12/3 platforms: LinkedIn Easy Apply,
  SmartRecruiters, Lever, Braintrust and Fillout. It uses a synthetic
  applicant. A user's real recorded forms and answers stay in their own
  storage. Point `GIGRADAR_EVAL_FIXTURES_DIR` at a directory holding
  `knowledge.json` and `forms/*.json` and it runs as a second suite
  (`fixtures.ts`). The loader validates every file and cross-checks field
  ids and resume ids.
- **Running it.**
  - `npm run eval:apply` exits 0 only when every fixture passes. Options:
    `--candidate <name|module>`, `--json`, and `--record`, which appends to
    `apply_eval_runs`.
  - Install Chromium with `npx playwright install chromium` to run the
    engine candidate locally. CI installs it before running the evals.
    Use `--candidate engine` to run only the saved-HTML suite.
  - The `/evals` page shows the latest score per suite, per-check totals,
    every failure and earlier scores. Its "Run evals now" button records
    reference runs. Use the CLI with `--record` to include engine results.
  - Run it before merging any change to the apply engine or answer recall.
- **Cross-knowledge evals** (`src/lib/evals/cross-knowledge/`, PANT-2012),
  run on the built-in suite and reported as `crossKnowledge`. Draft
  fixtures hold a static matched graph (never the owner's store) and score
  that the prompt kept direct, transferable and unknown apart, that the
  answer about an adjacent requirement is framed around the transferable
  work and cites a `graph-cross:` source, that nothing is flagged
  `unverified-negative`, and that no unknown is mentioned. The same draft
  without the graph (a bare negative) must fail. Engine fixtures check
  that a saved negative the graph contradicts goes to `needs-answer`
  where recall alone would have sent it, and that the owner's "No" on a
  yes/no choice stands. Round-trip fixtures run the real store on an
  in-memory database of their own (`openIsolatedDb()`): seed the graph,
  the question goes to `needs-answer`, the owner answers "No" or "None",
  and the same question must resolve from the saved answer with the
  requirement's status unchanged and nothing left open.
- **Thin-listing evals** (`src/lib/evals/thin-listing/`, PANT-3062), run
  on the built-in suite and reported as `thinListing`. On an isolated
  database with a small seeded graph, a gig with no description, or one
  whose description names nothing the graph backs, must fall back to the
  stored resume (`tailoringFallbackReason()`), a no-description teaching
  listing must get the teaching resume through its role family, and the
  draft prompt must carry the thin-listing instruction. A listing the
  graph backs must still be tailored and get no such instruction.
- **Duty-fit evals** (`src/lib/evals/duty-fit/`, PANT-4309), run on the
  built-in suite and reported as `dutyFit`. Invented listings in both
  directions (misleading titles with matching duties, attractive titles
  with duties not on record, thin listings, excluded main functions, a
  single mention of one, injected instructions) across contract,
  fractional and full-time, against an invented record. The report counts
  wrong refusals and wrong passes, and the same counts for the title-only
  keyword tier for comparison. Any wrong verdict fails the run. Real
  anonymised listings plug in as more fixtures.

## The owner's private overlay

A user's own implementation (private scrapers, session handling, exact gate criteria, profiles and saved answers) plugs in as **user-layer config + private source/apply adapters**. It refers to and pulls in the core; it does not live in it. Anyone cloning gigradar brings their own.

## Applicant content library

The Content page and MCP tools share a `content_items` table in the existing
user-layer SQLite store. Item IDs identify a source and its normalized text
hash. Re-importing that version keeps its date and controls. A new version
gets a new ID so draft provenance retains its meaning. The scheduler refreshes
configured folders and URLs at scan time. The Content page can refresh the
same sources on demand. Ingestion and lexical search run locally.

Draft generation retrieves separately for voice and evidence. Enabled,
role-scoped voice items contribute local style statistics and a few selected
exemplars. Evidence excerpts compete for space in the same character budget
and are labelled with source IDs. The model sees the selected excerpts and
style statistics only during drafting. The grounding pass checks the cover and each free-text answer against the
resume, owner-confirmed answer memory when available, configured terms and
retrieved evidence, and the app verifies exact supporting excerpts
before storing citations. Missing or unverified claims are flagged, and the
review is invalidated after text edits. The model-based assessment can still
miss a claim, so the draft review remains the applicant's sign-off.

A missing fact is never evidence that the applicant lacks something. A
sentence that volunteers a lack of a skill, tool, domain or experience ("I
have no X experience", "I haven't used Y") is flagged `unverified-negative`
unless it cites an exact quote from an owner-confirmed `answer:*` source,
whatever the model's assessment said (`isSelfDisqualifyingNegativeClaim()` in
`src/lib/content/review.ts`). Eligibility and compliance negatives (visa
sponsorship, convictions, conflicts of interest) are left to the ordinary
check. `evaluateAutoFire()`'s content sanity check refuses a draft holding such
an uncited negative or an unfilled placeholder (`hasUnresolvedPlaceholder()`:
`[Company Name]`, `{{name}}`, `TBD`) in the cover or any answer.

### Notifications (`src/lib/notify/`, PANT-4782)

Writing something down and interrupting the person are separate.

- **Recording.** `raiseIssue()`/`persistIssue()` always store the issue for the
  Issues page and record a row in `notification_events`; `notify: false`
  records none. They never send a popup. `recordNotificationEvent()` records
  something that is not an issue. An event's `key` names one happening, so the
  same key is told once: again after `repeatAfterDays`, when its issue was
  settled before it could be told, or when the caller says it happened
  `again` (an application that was tried again and stopped again; resolving
  its issue is not enough).
- **Delivery.** `deliverNotifications()` (`deliver.ts`) is the only caller of
  `sendDesktopNotification()`. `tickNotifications()` (`tick.ts`) runs it for
  every active search profile and puts the profile's name before the title of
  any but the owner's. The scheduler ticks every minute. The dashboard process
  (`src/instrumentation.ts`) and the watchdog are backups: they deliver only
  when no scheduler has ticked for 5 minutes, and never with desktop
  notifications disabled. Delivery also finds replies from people (unified inbox) and calls about to start
  (interview rounds). An event is claimed before it is sent, so a crash loses
  a popup rather than repeating it. Events whose issue was resolved, whose
  thread was handled or whose time passed are dropped.
- **Kinds** (`policy.ts`, `NOTIFICATION_KINDS`). Each is `on` (popup),
  `summary` or `off`. On by default: `call-soon`, `interview`, `reply`,
  `needs-answer`, `signed-out`, `source-down`. Summary: `follow-up`,
  `problem` (every issue that names no other kind) and `activity`. Off:
  `new-match` (`notifyOnGreenMatch: true` still turns its popup on) and
  `browser-waiting`. A new raise site picks a kind; only something the person
  must do, or wants to know now, may use one that is on.
- **Limits.** Quiet hours (22:00-08:00 in the owner's time zone; calls may
  pass) and `notify.maxPerDay` (6; calls are exempt) move an event to the
  daily summary. The summary goes out once a day at `notify.summaryTime`
  (09:00), and only when it holds something. It leaves 2 minutes later, so
  jobs due at that same minute are in it.
- **Outages** (`outages.ts`, table `source_outages`). A failed scan, status
  sync or mailbox read is counted, not reported. It is told once, after it has
  failed for `notify.sourceDownAfterHours` (24). A sign-in page is told as
  `signed-out` once a second attempt at least 30 minutes later also meets it.
  Any success ends the outage, resolves its issue and allows the next one to
  be told. The issue has one button: sign in, reconnect, or check again. A
  source that is disabled is never reported.
- **Text.** Title says what happened, body why it matters, and one action
  opens a dashboard page. `plainText()` strips URLs and HTTP codes, and
  `boardName()` gives a board's real name. On Linux the popup has a button; on
  macOS a click works when `terminal-notifier` is installed. Elsewhere the
  text names the action. **Settings > Notifications** has every control and
  lists recent notifications with links.

`src/scheduler/__tests__/notification-replay.test.ts` replays a week of source
failures and empty syncs and expects no popup.

`GIGRADAR_DISABLE_NOTIFICATIONS=1` (or `true`) turns off native desktop
notifications (`src/lib/notify/desktop.ts`) for the process. `vitest.setup.ts`
sets it for every test run; headless hosts such as a T3 plugin session set it
and surface notifications their own way.

The optional webhook sink (`Config.notify.webhookUrl`, see "Secrets" above)
ignores that flag: every genuinely new (post-dedupe) `error` issue from
`raiseIssue()`/`persistIssue()` POSTs JSON `{title, kind}` (`kind` from
`context.kind`, or null) and nothing else, no message, context values or
third-party text. Warnings and deduped repeats send nothing; a status sync
summary is a warning, and a failing source reaches the webhook as its one
outage issue. The POST has a
5-second timeout; a failure, timeout or unset env var never breaks issue
raising. Omit `notify` and the sink is inert.

The library uses lexical search over stored text, without an embedding index.
Deleting an item removes its active text. Historical drafts can retain an
item ID and the generated language. See the [Content library guide](content-library.md).
