# Verify hp-01-post-to-draft, round 2

skill_invoked: skills/verify/SKILL.md
PR 717, head 795e9080. Judged: that commit alone. The merge of dev before it was left out as asked.
"Probe" = a throwaway script outside the repository, run against the head and deleted.

## Verify Evidence

### Acceptance Criteria
AC-1 to AC-14 were supported in round 1. Those the commit touches:
- **[supported]** AC-1: a quote that is not in the post is refused and named.
  Artifact: src/lib/hiring-posts/reading.ts:31-38; reading.test.ts:19, 29. The reverse has a gap: some quotes that are in the post are refused too (review N1).
- **[supported]** AC-2: `hiring` needs a hire and a role quote; "." and a zero-width space no longer count.
  Artifact: reading.ts:33; reading.test.ts:33.
- **[supported]** AC-5: the owner's reading counts; after a changed text the list names the earlier answer.
  Artifact: src/lib/store/hiring-posts.ts:295-298; store test "says that the owner answered an earlier text, until the owner answers again".
- **[supported]** AC-6: one row for the same post with tracking parameters, now for X and Reddit too.
  Artifact: src/lib/hiring-posts/post-key.ts:18-25; post-key.test.ts, X and Reddit cases.
- **[supported]** AC-8: a cut-off view keeps the full text and now fills empty details only.
  Artifact: store/hiring-posts.ts:218-220; store test "fills in an author, profile, headline and day given later, and replaces none".
- **[supported]** AC-12: an erased text is gone, also from the database file.
  Artifact: store/hiring-posts.ts:156-168; store test "leaves nothing of an erased text in the database file". Probe: 898 markers before, 0 after an erase inside an outer transaction; 0 after a text was replaced.
- **[supported]** AC-15: `npm test` and `npm run typecheck` pass. Artifact: GitHub check on this head.
- **[supported]** AC-16 TRIAL still stands: section 1 of the skill, the sorting part, is identical to round 1. In trial.json only the links changed. The saved readings still give 40 of 40 with the new quote check.
- **[absent]** AC-17 LIVE: not deployed.

### Fix claims
- **[supported]** F1 LinkedIn ids after an underscore. Artifact: post-key.ts:18; post-key.test.ts:10, 18. Probe: also `_share-`; two different activity ids stay apart.
- **[supported]** F2 pace stated before step 1. Artifact: SKILL.md:15-22.
- **[supported]** F3 a letter or digit needed, Unicode word edges. Artifact: reading.ts:33-37; reading.test.ts:33-36.
- **[supported]** F4 `sameAs` counts only while the other post is open. Artifact: store/hiring-posts.ts:260-261; store test "shows a joined post again when the other one is no longer open". Chains are not covered (review N2).
- **[supported]** F5 empty details are filled for known and cut-off posts. Artifact: as AC-8.
- **[supported]** F6 the list says the owner answered an earlier text. Artifact: as AC-5.
- **[supported]** F7 X and Reddit link forms. Artifact: as AC-6.
- **[supported]** F8 secure_delete is on during writes and restored. Artifact: as AC-12. Probe: the setting is as before after a normal write, a refused write, a write in an outer transaction and one in an outer transaction that is rolled back, starting from ON, FAST and OFF.
- **[supported]** F9 destructiveHint true. Artifact: src/mcp/tools/hiring-posts.ts:73; annotations.test.ts:145, 233.
- **[supported]** F10 `.example` hosts. Artifact: trial.json, 40 of 40 links.
- **[supported]** The skill is in t3/gigradar-plugin.json:44. Artifact: src/lib/t3/__tests__/plugin.test.ts, 8 tests pass.

### Command/Test Results
- **[failed]** hiring-posts, annotations, t3 and server tests, 2 workers, loaded machine: 171 passed, 1 failed (172).
  Artifact: src/mcp/__tests__/server.test.ts, "loadConfig() throwing ...", 30 s timeout.
- **[supported]** That file alone on the same head: 25 of 25 pass, that test in 1.5 s. The failure is the load.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** GitHub check `ci` on 795e9080: pass (run 52409275283). The full suite and the apply evals were not run again here, as asked.

## Summary
22 supported, 1 failed, 1 absent. Evidence only, no verdict.

## After round 2 (note by the integrator, not the reviewer)
N1, N2 and N3 fixed in fdfd37a6 with tests: 82 of 82 in the hiring-post files, typecheck 0, trial readings still 40 of 40.
