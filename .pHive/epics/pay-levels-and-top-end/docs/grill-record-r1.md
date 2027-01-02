# Grill Record — pay-levels-and-top-end

**Source draft:** `.pHive/epics/pay-levels-and-top-end/docs/design-discussion.md`
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** present
**round_number:** 1
**unresolved_count:** 19
**Generated:** 2026-12-27T16:38:19Z

## Summary

- Vocabulary mismatches: 2 findings
- Hidden assumptions: 8 findings
- Unresolved tensions: 4 findings
- Convention violations: 1 finding
- Posture mismatches: 4 findings

All line numbers without a file name refer to the draft. Turn state, claim paths, inference safety, floor handling, snapshot mechanics and statistics are left to the architect's review.

## Vocabulary mismatches

- **V1** — "Band" has two meanings. Line 49 defines it as pay against a profile floor, matching CONTEXT.md. Elsewhere it means the pay range in the posting.
  - Draft location: line 49 (definition); lines 17, 69 and 97 ("posted band", "ask against band")
  - Reference: `.pHive/CONTEXT.md`, "Band"
  - Question for planner: What will the posted pay range be called in fields, tools and reports, so that it is never confused with in-band and out-of-band?

- **V2** — "Red from a hard knockout" does not match what red means. Red is set by one red keyword in the title. A red keyword is not one of the hard limits in Needs.
  - Draft location: line 83
  - Reference: `src/lib/matching/tiering.ts:54`; `.pHive/CONTEXT.md`, "Tier" and "Needs"
  - Question for planner: Should a gig that clears a pay level leave the queue because of one title word? If only hard limits should remove it, which signal carries them?

## Hidden assumptions

- **H1** — Draft assumes that better type inference and pay parsing will reach gigs already in the store. The queue ranks on the stored level. That level is rewritten only when a scan sees the gig again or when the `apply` config is saved. Existing pay flags are also kept by the maintenance pass.
  - Draft location: lines 59 and 197 ("no back-fill")
  - Why this matters: Slice 1 could ship and pass its tests while current gigs keep "no level". This repeats the main failure: built, but with no effect.
  - Evidence: `src/lib/store/gigs.ts:111`, `src/mcp/tools/config.ts:181`, `src/lib/store/maintenance.ts:131`
  - Question for planner: What re-evaluates stored gigs after an upgrade, and what shows the before and after counts?

- **H2** — Draft assumes that neutral pay inside a level is enough to keep unknown pay from being a penalty. A level that does not set `unbanded: "include"` rejects a gig with no posted pay, so the gig has no level at all. It then ranks below every level, is held under `unleveled: "hold"`, and is never added by a filler that takes only "chosen levels".
  - Draft location: line 15 (promise); lines 81 and 87 (mechanism)
  - Why this matters: The penalty moves from the score to level placement, where it is larger.
  - Evidence: `src/lib/matching/priority-level.ts:69`, `src/lib/apply/queue-ranking.ts:19`, `src/lib/store/apply-queue.ts:333`
  - Question for planner: Where does a good gig with unknown pay sit, and does it enter the queue without the owner knowing about the `unbanded` option?

- **H3** — Draft assumes the queue will hold real work when cutover starts. The filler is off by default, needs chosen levels, and runs only after a scan. Slice 7 has no minimum for live, leveled rows. An empty comparison and an empty "clean day" would both pass.
  - Draft location: lines 87 and 101
  - Why this matters: The research brief rates cutover over an empty or stale queue as high risk. The draft's risk section covers only a flood.
  - Question for planner: What must be true of the queue before the comparison counts, and what must happen on a day for it to be "clean"?

- **H4** — Draft assumes that filling in level order works with turn-taking. With a per-run limit, the first level can use the whole limit. Its partner level is then empty in the queue, and by rule the first level takes every turn.
  - Draft location: lines 73, 87 and 153
  - Why this matters: The two levels would look paired in config but would not run side by side.
  - Question for planner: Does the per-run limit follow the same turn-taking rule as claims?

- **H5** — Draft assumes that an agent will open the pay-filtered search URLs. No slice gives this step to a scheduled run. The current skill's sourcing lane only calls `run_scan`. The draft also does not say how the owner sets `search.payFloor`; the config tool accepts a fixed list of sections, and `search` is not one of them.
  - Draft location: line 93
  - Why this matters: High-pay search on signed-in boards could exist without ever being used.
  - Evidence: `.claude/skills/gigradar-apply/SKILL.md`, "Keep the work visible"; `src/mcp/tools/config.ts` (`ConfigSectionEditsSchema`)
  - Question for planner: Which run opens these searches, how often, and how is a missed run shown?

- **H6** — Draft assumes that a "check pay" mark gets cleared. It names no person, run or time limit. An LLM check exists, but it needs a credential and is capped per run. Confirming the pay does not recompute the level.
  - Draft location: lines 63 and 151
  - Why this matters: A real high-paying gig can stay marked until the posting closes.
  - Evidence: `src/lib/matching/comp-anomaly.ts:49`, `src/lib/store/gigs.ts:964`
  - Question for planner: Who or what resolves the mark, by when, and what happens if nobody does?

- **H7** — Draft assumes that the filler can add gigs freely. Under the default "required" research setting, the MCP enqueue path refuses a gig with no research on file. The scan's own path skips that check, and the submit check applies it later.
  - Draft location: line 87
  - Why this matters: One path leaves the queue thin. The other fills it with gigs that may all be refused at submit time.
  - Evidence: `src/lib/apply/apply-loop.ts:240`, `src/lib/config/schema.ts` (`ResearchGateConfigSchema`)
  - Question for planner: Which path does the filler use, and when is the research done?

- **H8** — Draft assumes that the pay asked and the resume version will be supplied. It says where they are stored but not how each kind of run provides them. The visible-browser flow depends on the agent passing them in, and slice 2 does not mention a skill change.
  - Draft location: line 69
  - Why this matters: "Unknown" is honest, but if most rows are unknown the market check has nothing to compare.
  - Question for planner: Which callers must send these values from the day slice 2 ships, and what share of new rows must be complete?

## Unresolved tensions

- **U1** — Draft says higher pay is "never a reason to skip a job", then stops automatic mode from sending a "check pay" gig by default. An agent following the skill stops on that refusal and moves to the next item. For an owner who relies on automatic runs, this is a skip caused by high pay.
  - Draft location: lines 14, 111 and 151; line 154 ("the cost of a false flag is small")
  - Tension: Protection against a typo against the promise that high or unusual pay never holds a job. Applying to a job with a typo costs little. Building a pay ask from the typo is the real harm, and line 63 already forbids that.
  - Question for planner: Is a hold needed when no ask may be built from the figure? If it stays, how does the draft justify it against line 14?

- **U2** — Draft says a "check pay" gig "keeps its place near the top" and also gives it a neutral pay score. A real but unusual high rate would then rank below ordinary, verified pay in the same level. The existing hourly and monthly triggers remain, and the draft reviews only the yearly limit, so top contract rates are the most exposed.
  - Draft location: lines 14, 63 and 154
  - Tension: Doubtful pay must not distort the list, but real top pay must not lose to average pay.
  - Evidence: `src/lib/matching/comp-detection.ts:14`
  - Question for planner: Which position is intended, and are the hourly and monthly limits still right for the top end?

- **U3** — Draft promises a check on which pay gets answers but expects "not enough data yet" for some time. It offers no useful output in the meantime, and with no back-fill earlier applications add little.
  - Draft location: lines 18, 97, 121 and 197
  - Tension: The owner needs to know whether the asks are too high or too low, but the only planned test needs many replies.
  - Question for planner: What can the first version state without replies, such as how asks compare with posted ranges, how much pay is unposted and how many gigs each level finds? Will it say directly that the "too high or too low" question is still unanswered?

- **U4** — Draft says that no open question blocks work and that defaults apply, yet several steps wait for the owner: the review for #519, the #526 and #527 gates, the first fill limit and board checks. No default is given if the owner does not respond.
  - Draft location: lines 137, 139, 149, 153 and 157
  - Tension: Progress by default against owner gates placed just before the step that makes levels take effect.
  - Question for planner: Which gates can be replaced by a measured pass condition and a notice, and which truly need the owner?

## Convention violations

- **C1** — Draft lets the filler leave gigs out without saying so. The preview must count dead rows, but the filler has no matching rule for gigs left out by the limit, by having no level or by not being in a chosen level.
  - Draft location: line 87, compared with line 89
  - Convention: `.pHive/CONTEXT.md`, "Gate" ("nothing is silently dropped")
  - Question for planner: Will each fill report how many gigs it added and left out, with reasons, and flag high-paying gigs among those left out?

## Posture mismatches

- **P1** — Draft calls every slice releasable, but levels do not decide the scheduled runs until slice 7. Slices 1 to 3 do not say what the owner will see. Line 188 also allows work to stop after slice 4, which would leave the levels built and unused again.
  - Draft location: lines 53, 101, 129 and 188
  - Posture reference: Hive `tpm` working-state rule (each slice states what works after it); goal at line 8
  - Question for planner: What does the owner see working after each slice, and what is the thinnest early path where one real run takes leveled work from core?

- **P2** — Draft spreads activation over many settings: filler on, levels chosen, shared positions, daily target, eligible levels, dry run, search pay floor and client restarts. Several are off or do nothing when unset. No slice owns turning them on or checking them together.
  - Draft location: lines 77, 87, 93, 101, 109 and 131
  - Posture reference: goal at line 8; the brief's finding that shipped ordering had no effect
  - Question for planner: Which slice delivers one readiness check that names each inactive setting, and who applies the settings on the live install?

- **P3** — Draft verifies the parts but not the result. Its tests cover ordering and storage, and its version check covers builds. Nothing shows from live data that recent applications followed the levels, and nothing warns if a run goes around core or a level gets no work.
  - Draft location: lines 65 and 161-178
  - Posture reference: goal at line 8 ("what gets found, ranked or applied to")
  - Question for planner: What standing measure proves that levels are in effect after cutover, and what warns when they stop?

- **P4** — Slice 1 is not a small slice. It combines parsing, pay checks, effective pay across surfaces, sort units, type inference in two systems, a new pay-basis field, a new "check pay" state and version reporting.
  - Draft location: lines 57-65
  - Posture reference: Hive `tpm` rule that a bug should be traceable to one thin slice
  - Question for planner: Which parts can ship and be checked alone, and which one changes the owner's list first?

## Notes

- Several findings combine into one path where everything ships and nothing changes: old gigs keep no level (H1), gigs with no level never enter the queue (H2), the filler is off (H3, P2), cutover passes on an empty day (H3), and nothing reports it (P3).
- The filler choice, dead-row filter, "no conversion" rule and refusal to name winners early are consistent with the brief.
- This pass read the draft, brief, CONTEXT.md and code. It ran no tests and did not inspect a live install.

## Out of scope (this pass)

This record does not propose solutions, score quality, gate work or prioritize findings. Each finding ends with a question for the planner to resolve or accept with a reason.
