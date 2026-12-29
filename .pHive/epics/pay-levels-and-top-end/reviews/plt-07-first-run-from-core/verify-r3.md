# Verify evidence, plt-07 round 3

skill_invoked: skills/verify/SKILL.md
Pull request 726, head 32f9e6bbd64720b3bb1daa8f7e10dff8c284b8d5. In scope: commits 57da5dc4 and 32f9e6bb. The merge of dev between them (97181c20) is reviewed elsewhere; only its effect on CI is named here.
"S" is `.claude/skills/gigradar-apply/SKILL.md`, "M" is `src/mcp/__tests__/submit-policy.test.ts`, "T" is `src/lib/store/apply-started.ts`, "R" is `src/lib/store/apply-reservations.ts`.
"Probe" is a throwaway test on invented stores through the MCP tools with a moved clock, deleted after use.

## Verify Evidence

### Rework, as claims
- **[supported]** G1: a held gig gets no slot, in any order of reserve, start and check. Artifact: R:144; M "gives a held gig no slot, in whatever order..."; probe with the first run's slot live, then expired: the stranger gets "already reserved", then `started-no-outcome`, also after its own `started`.
- **[failed]** G1: "a live slot always means own start or looked first". Artifact: probe, two exceptions. While a slot is live, `check_submit` answers `allowed: true` to anyone, but `reserve_apply_slots` refuses the stranger. During a cleared lease another run does get the slot and `allowed: true`; `workTogether` then names the holder.
- **[supported]** G1: a second `started` extends nothing. Artifact: T, `MIN(s.observed_at)`; M "does not let a second start extend the 30 minutes...".
- **[supported]** G2: `page-error`, `form-tool-failure` and `other` without a checkpoint keep the hold; with one the gig is parked. Artifact: T:7 and T:25; M, the `it.each` case and "keeps a gig parked with a checkpoint...".
- **[failed]** G2: the hold survives until someone settles it. Artifact: probe, started, `page-error` without a checkpoint, then `captcha` without a checkpoint: a slot is given and `allowed: true`.
- **[supported]** G2: S asks for no report when a send is undecided. Artifact: S "Undecided"; `apply-skill.test.ts`.
- **[supported]** G4: a send settled by proof with `liveSend: true` keeps its snapshot. Artifact: probe, `withSnapshot` 1 of 1 with it, and "1 of 1 applications from core have no snapshot" without it.
- **[supported]** G6: `check_submit` names `already-applied` for the held copy, so the rule in S can be followed. Artifact: probe with the send recorded on a twin; also after the copy was cleared.
- **[supported]** G7: the way out exists after 30 minutes with a daily target. Artifact: probe: refused, batch row with `episodeId`, resume, `owner-cleared`, slot, `allowed: true`, recorded.
- **[supported]** G7: the same without a daily target. Artifact: probe: refused, resume, `owner-cleared`, `allowed: true`; a second lane gets "Lease held by A".
- **[failed]** G7: the way out is always open at that moment. Artifact: probe. It opens `stuckAfterMinutes` after `started`. With `started` 15 minutes after the slot, or with `stuckAfterMinutes: 60`, resume answers "No matching open stuck episode" and the batch row has no `episodeId`. With the default and a start soon after the slot it is open.

### Other cases asked for
- **[supported]** Lease of a cleared gig ends mid-form: held again, and the same steps clear it again. Artifact: probe with and without a target.
- **[supported]** A cleared run that reports `page-error` stays held, first as `parked`, later as `started-no-outcome`. Artifact: probe.
- **[supported]** Abandon keeps the hold; undo, resume and `owner-cleared` open it. Artifact: probe with a plain start and with a parked `other`.
- **[supported]** Parked doubt answered by the owner: refused without the `questionId`; with it cleared, slot, `allowed: true`; after a new `started` and a dead run it is held again. Artifact: probe.
- **[failed]** A gig parked at a captcha, answered, sent and then left by a dead run stays held. Artifact: probe: `parked` until the automatic abandonment after 7 days, then a slot and `allowed: true`. S asks for no new `started` after a resume.

### Command/Test Results
- **[supported]** `npm run typecheck` on GitHub for this head. Artifact: Actions run 52459601580.
- **[failed]** `npm test` on GitHub for this head: 1 file of 445 fails, `src/lib/config/__tests__/config-schema-version.test.ts`, both tests. 15 `boardCare` keys came with the merge of dev and are not in `config-keys.json`. Artifact: the same run.
- **[absent]** `npm run eval:apply` and `npm run test:e2e` for this head: skipped after that failure.
- **[failed]** The pull request can be merged: GitHub says CONFLICTING. Artifact: `git merge-tree` with dev 2fa11a7d, one conflict, `docs/mcp-setup.md`.
- **[supported]** Eleven related test files here, two workers: 296 of 296 passed.

## Summary
14 supported, 6 failed, 1 absent. Evidence only, no verdict.
