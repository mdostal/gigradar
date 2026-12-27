# Grill Record — pay-levels-and-top-end

**Source draft:** `.pHive/epics/pay-levels-and-top-end/docs/design-discussion.md` (revision 2)
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** present
**round_number:** 2
**unresolved_count:** 11
**Generated:** 2026-12-27T19:07:30Z

Round 1 is kept in `grill-record-r1.md`. This round tests revision 2 against one full day of real scheduled browser runs. Line numbers refer to the draft as of commit `7fb4b263`, unless a story is named.

## Summary

- Vocabulary mismatches: 1 finding
- Hidden assumptions: 5 findings
- Unresolved tensions: 2 findings
- Convention violations: 1 finding
- Posture mismatches: 2 findings

## Vocabulary mismatches

- **V3** — "Slot" has two meanings: a scheduled run, and a reservation handed out by core.
  - Draft location: lines 77 and 79 ("one scheduled slot", "the slot counts as passed"); `plt-14` ("when a slot is granted")
  - Reference: `.pHive/CONTEXT.md`, "Reservation" and "Daily target" ("live slots count toward it")
  - Question for planner: Which word names the scheduled run, so that a pass condition cannot be read as a reservation count?

## Hidden assumptions

- **H9** — Draft assumes that `dryRun` means nothing is sent. Agents that apply in the visible browser may treat `check_submit` as advice and send while the setting is on. `plt-07` tells the skill to list a dry-run gig and go to the next one.
  - Draft location: line 77; `plt-07` DO, skill update
  - Why this matters: on an install that has always applied through the browser with `dryRun` on, moving a run to core stops every application that day. The pass condition of three applications can then never be met.
  - Question for planner: What must be decided about `dryRun` before the first run moves, and which check refuses to start if it is still on?

- **H10** — Draft assumes that live browser sends reach `record_application`. An install may log to a file and import it through `recordApplication()` with a past date. `plt-08` deliberately does not capture a snapshot on that path.
  - Draft location: line 83; `plt-08` DO NOT, first item
  - Why this matters: every test passes and no real application ever gets a snapshot. The 90% target is measured on rows that do not exist.
  - Question for planner: What shows, on the first day live, that real sends carry a snapshot, and which step moves an existing run to the live call?

- **H11** — Draft assumes that a stored "closed" is true. `plt-01` skips archived and unavailable gigs. A scan can mark a gig closed while its page is still open and accepting applications.
  - Draft location: line 55; `plt-01` DO, first item
  - Evidence: `src/lib/store/gigs.ts` clears `unavailable_since` when a listing is seen again, but leaves the archived status
  - Why this matters: a strong gig leaves the queue with a correct-looking reason, and more firmly than before.
  - Question for planner: What brings a returned gig back, and how does that avoid reviving one that the source itself lists as closed?

- **H12** — Draft assumes that the pay a board shows is the employer's figure. Boards keep old copies. The employer's own page can state a different range and a later closing date.
  - Draft location: lines 67 and 83 (pay basis, `postedRange`)
  - Why this matters: level, order and pay ask can all be built from an outdated range, and the snapshot then freezes it.
  - Question for planner: When the run opens the employer's page and the range differs, which figure wins, and does it recompute the level before the ask is written?

- **H13** — Draft assumes that a search step that was "worked" was read. `plt-12` records a visit from the tab address. A sign-in page has a valid address too. No story mentions sign-in at all.
  - Draft location: line 97; `plt-12` DO, skill step
  - Why this matters: a signed-out board looks like a board with nothing new. CONTEXT.md forbids exactly this for sources: "an expired session must not look like no matches".
  - Question for planner: What evidence from the page is needed before a visit counts, and what happens when the page is a sign-in form?

## Unresolved tensions

- **U5** — Draft measures a clean day by a minimum number of applications, and also says fit is judged first. A number that must be reached rewards sending weak applications.
  - Draft location: line 79; `plt-07` `minFromCore`
  - Tension: an empty day must fail, but a day on which good judgment left few jobs must not.
  - Question for planner: Can a gig that was taken from core, read and skipped with a reason count toward the pass condition?

- **U6** — Draft counts any application without a consumed reservation as "around core". High-pay finds from boards, company sites and browser searches are first stored when they are recorded as applied, so the best applications would lower the measure.
  - Draft location: line 105; `plt-12` skill step; `plt-14` `aroundCore`
  - Tension: discovery during a run against an order that only knows what was stored before it.
  - Question for planner: Must a find be stored and leveled before it is applied to, and is that step short enough that a run will really do it?

## Convention violations

- **C2** — Draft retires the old prompt after one clean day of ordering. That prompt also carries rules core does not have: sign-in with proof, a completeness check, reruns, closing tabs, and never answering with something that is not on file.
  - Draft location: lines 19 and 105; `plt-14` DO, last two items
  - Convention: `CLAUDE.md`, RULE 0; `.pHive/CONTEXT.md`, "A Source that needs a login throws on auth failure"
  - Question for planner: Where does each rule live afterwards, and what proves none was lost before the prompt is archived?

## Posture mismatches

- **P5** — Draft proves the order of the work but not that the work happened. A run that never starts, stops at a usage limit or skips every board leaves no row to measure. The standing measure looks only at applications that exist.
  - Draft location: line 105; `plt-14` `levelOrderShare()`
  - Posture reference: goal at line 19 ("a standing measure proves it")
  - Question for planner: Which component notices a run that did not happen, and does it keep working when the tool that starts the runs is the thing that broke?

- **P6** — Draft makes "deployed, switched on and checked" part of each story, but names no path for it. The live install may carry patches that `dev` lacks, and long-lived clients keep the old build until they restart.
  - Draft location: lines 51 and 133
  - Posture reference: `docs/ARCHITECTURE.md`, two runtime modes; round 1 finding P2
  - Question for planner: Who merges the carried patches, and before which story, given that `plt-01` is the first one to deploy?

## Notes

- H9, H10, H13 and P5 repeat the pattern of round 1: tests pass and nothing changes in real use. Each was seen in one day of real runs, not inferred.
- A repair made outside core that day was read in the same pass. It had the same weaknesses as U5 and P5: it demanded a count, and its checker lives in the same tool as the runs it checks.
- This pass read the draft, all stories it cites, CONTEXT.md and code. It ran no tests.

## Out of scope (this pass)

This record does not propose solutions, score quality, gate work or prioritize findings.
