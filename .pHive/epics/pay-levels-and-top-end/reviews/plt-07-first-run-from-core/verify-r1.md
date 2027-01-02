# Verify evidence, plt-07 round 1

skill_invoked: skills/verify/SKILL.md
Pull request 726, head c5a079c16c505221a51e3518e75495daa099c21e, against dev a4014486.
"S" is `.claude/skills/gigradar-apply/SKILL.md`, "Q" is `src/lib/apply/__tests__/queue.test.ts`, "L" is `src/lib/status/__tests__/level-readiness.test.ts`, "R" is `src/lib/status/level-readiness.ts`.
"Probe" is a throwaway test on invented stores, deleted after use.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: configs that differ only in a private floor give equal fields apart from `order.place`, and no rank key or score.
  Artifact: `src/lib/apply/queue.ts` `previewBatch()`; Q "says the same about each gig whatever the private floor is, apart from its place". It compares items only, not `skipped`. The same test shows that the order changes with the floor; see review F6.
- **[supported]** AC-2: older code than the checkout gives `core.stale` with a restart step. Artifact: `queue.ts` `answeringCore()`; Q "names the code that answers, and a restart step when the checkout has moved on". The test uses versions of a packaged build, not commits.
- **[supported]** AC-3: a dry run is not allowed, says it would have been sent and which setting to change. Artifact: `src/lib/apply/autofire.ts:624`; `src/mcp/__tests__/submit-policy.test.ts` "the dry run refuses a browser check...".
- **[supported]** AC-4: no applications, or too few live rows: not passed, and `missing` names it. Artifact: L "fails a day without an application, and a day with too few live rows...".
- **[supported]** AC-5: enough rows and three applications with consumed slots pass. Artifact: L "passes a day with enough live rows and three applications from core...". It does not prove that the batch order was followed; see review F5.
- **[supported]** AC-6: one application and two gigs closed with a reason pass; without an application it fails. Artifact: L "counts gigs closed with a reason, but needs one application".
- **[supported]** AC-7: an application from core without a snapshot fails the day. Artifact: L "fails a day with an application from core that has no snapshot". Limit: an application of the day sent without a slot is not looked at. That follows the DO list, but not every reading of this criterion.
- **[supported]** AC-8: `dry-run-off` is not ok and says that nothing will be sent. Artifact: R, check `dry-run-off`; L "fails only the setting that is missing".
- **[supported]** AC-9: the skill names `core`, the lowest schema and the dry-run branch, and holds no level id or pay figure. Artifact: `src/mcp/__tests__/apply-skill.test.ts`. The test finds quoted names with a hyphen only; reading the whole skill found no owner preference, order, floor or level name.
- **[supported]** AC-10: tests, typecheck and evals pass. See the command results.
- **[absent]** AC-11 LIVE: needs a deploy.

### DO items without their own criterion
- **[supported]** `skippedSummary`, and at most 50 rows in `skipped`. Artifact: Q "counts every skip by reason, and names at most 50...".
- **[failed]** "never dropping a gig that holds a level without counting it". Rows behind the `limit` are in neither `items`, `skipped` nor `skippedSummary`. Probe: 25 open gigs in a level, default limit: 20 items, an empty summary, five gigs not mentioned. Review F4.
- **[supported]** `levels-have-room`. Artifact: L "levels-have-room: ..." (5 cases).
- **[supported]** `cutover` with its three arguments, day in the owner's zone. Artifact: `src/mcp/tools/apply.ts`; L "takes the day in the owner's zone, today by default".
- **[supported]** `CONFIG_SCHEMA_VERSION` and its test. Artifact: `config-schema-version.test.ts` "sees a new key at any depth". Probe: the schema has no `$ref`. Only the free `sources[].settings` and `memory.settings` cannot be seen.
- **[supported]** Skill: the three stops, the dry run, research before the slot, a full `record_application`. Artifact: S; `apply-skill.test.ts`. The tests read words, not behaviour.
- **[absent]** Close #525. The result is noted on the issue; it stays open until this review is done.

### DO NOT items
- **[supported]** No order, floor or level name in the skill. Artifact: S.
- **[supported]** No owner approval in the gate; `dryRun` is never switched. Artifact: R `readCutover()`; S "Dry run".
- **[supported]** Old prompt and other slots untouched. Artifact: the list of changed files.
- **[supported]** No refusal weakened. Artifact: `autofire.ts` has one changed line, the reason text. No code reads the old text.

### Claims in the comment on #525
- **[supported]** Row 1: batch, slot before the posting, `started` and `blocked`, tab left open, turn ends with a question. Artifact: S step 1.
- **[supported]** Row 2: the stops, recording never refused, RULE 0. Artifact: S "RULE 0", steps 1 and 4.
- **[supported]** Row 3: `docs/t3-integration.md` had no rank key or reservation before, and #726 adds them; the glossary has the terms. Artifact: the file at a4014486; `.pHive/CONTEXT.md`.
- **[supported]** Row 4: both tests compare the table with the registered tools. Artifact: `annotations.test.ts:258`, `server.test.ts:109`.

### Fallback Claims
- **[supported]** Without a registered program `core` falls back to the checkout and `stale: false`. Artifact: `answeringCore()`. No test covers it.

### Command/Test Results
- **[supported]** `npm run typecheck`, `npm test`, `npm run eval:apply`: passed on GitHub for this head. Artifact: Actions run 52441406826. Not run in full here, as the brief asks.
- **[supported]** Eight related test files here, two workers: 219 of 219 passed.

## Summary
26 supported, 1 failed, 2 absent. Evidence only, no verdict.
