# Verify evidence, plt-07 round 2

skill_invoked: skills/verify/SKILL.md
Pull request 726, head 4826b8f3af9c2f78c1d1ae7d097225eb1a2a9031. New since round 1: commit cb44f714 and how the conflicts of the merge 4826b8f3 were settled. The merged code of #657 itself was not reviewed.
"S" is `.claude/skills/gigradar-apply/SKILL.md`, "Q" is `src/lib/apply/__tests__/queue.test.ts`, "L" is `src/lib/status/__tests__/level-readiness.test.ts`, "M" is `src/mcp/__tests__/submit-policy.test.ts`, "A" is `src/lib/apply/autofire.ts`.
"Probe" is a throwaway test on invented stores through the MCP tools, deleted after use.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1 to AC-9: unchanged by the rework; the tests named in verify-r1.md pass on this head. Artifact: the eight test files below.
- **[supported]** AC-10: tests, typecheck and evals pass. See the command results.
- **[absent]** AC-11 LIVE: needs a deploy.
- **[supported]** DO "never dropping a gig that holds a level without counting it" (failed in round 1). Artifact: `queue.ts:393`; Q "counts the gigs in a level behind the batch limit...".

### Rework, as claims
- **[supported]** F1: `ignored` releases the slot, `applied` and `archived` do not. Artifact: `src/lib/store/gigs.ts:1089`; L "gives a closed gig's slot back at once...", "gives no slot back for an applied or an archived gig".
  Probe, target 5, over the tools in the skill's order: seven closed and five recorded, all twelve got a slot, the next was refused with "daily target reached", and 7 judged, 5 taken were counted. `check_submit` refused the last two sends in that trial, as the policy's own default daily cap is lower.
- **[supported]** F1: no way around the platform or company cap. Artifact: L "keeps the platform cap and the company cap after slots were given back".
- **[supported]** F2: the batch and every claim hold such a gig back. Artifact: `src/lib/store/apply-queue.ts` `orderedCandidates()`; Q "does not come back as new work, the same day or later...".
- **[failed]** F2: "held back ... in `check_submit` until someone looked for proof of a send". Two ways round it.
  Probe 1: started 45 minutes ago, then `reserve_apply_slots` grants a slot, then `check_submit` gives `allowed: true` without a warning.
  Probe 2: started, then `blocked` without a checkpoint: the batch offers the gig as new work and `check_submit` allows it.
- **[supported]** F2: a run may send on its own slot; with no daily target it is warned for 30 minutes, then refused. Artifact: A:546; M "lets the run that holds the slot send", "only warns for a while...".
- **[supported]** F2: refused on both routes, no adapter call, and written to the audit log. Artifact: A:640 through `stop()`; M "is refused until a run has looked for proof..."; probe with an approved draft: no call, one `autofire_decisions` row with the reason. The row holds the reason text, not the rule name.
- **[supported]** F2: a second lane cannot take over a cleared gig. Artifact: probe, "Lease held by A", and `workTogether` names the holder.
- **[supported]** F3: doubt about fit is parked with a checkpoint and the run goes on; walls keep their rule. Artifact: S step 1; `apply-skill.test.ts` "parks a doubtful gig...".
- **[supported]** F6, F7, F8: said in `docs/ARCHITECTURE.md`, S step 5, the tool text and the comment at `CONFIG_SCHEMA_VERSION`.

### Merge with #657
- **[supported]** `pay: "unknown"` and `fractionalPitch` stay on the item, and `order.pay` says `not-posted` for the same gig, from one function. Artifact: `queue.ts` `payState()`, `isPayUnknown()`.
- **[supported]** `submitPolicy.missingInfo` under version 1 is right: no build with `core` was merged before it, so every build that gives a version knows the key. Artifact: `config-keys.json`.
- **[supported]** `reservation-state.ts` holds the same two functions as before, moved. Artifact: the merge diff.

### Command/Test Results
- **[supported]** `npm run typecheck`, `npm test`, `npm run eval:apply`: passed on GitHub for this head. Artifact: Actions run 52455817889.
- **[supported]** Eight related test files here, two workers: 236 of 236 passed.

## Summary
16 supported (the first covers nine criteria), 1 failed, 1 absent. Evidence only, no verdict.
