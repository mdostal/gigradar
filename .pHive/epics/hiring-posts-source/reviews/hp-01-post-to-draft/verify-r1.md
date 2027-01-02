# Verify hp-01-post-to-draft, round 1

skill_invoked: skills/verify/SKILL.md
PR 717, head b85129cf. Round 1, no earlier findings and no REWORK part.

Short names: `store` = src/lib/store/hiring-posts.ts, `store.test` = src/lib/store/__tests__/hiring-posts.test.ts, `reading` and `post-key` = src/lib/hiring-posts/, `tools` = src/mcp/tools/hiring-posts.ts, `tools.test` = src/mcp/__tests__/hiring-posts.test.ts. "Probe" = a throwaway script outside the repository, run against the head and deleted.

## Verify Evidence

### Acceptance Criteria
- **[supported]** AC-1: a quote that is not in the post is refused and named.
  Artifact: reading.ts:40-42; reading.test.ts:19; store.test:37 (also: nothing saved); tools.test:48. Probe: a quote taken from another post of the same call is refused. Limit: a quote of only "." or a zero-width character passes when the post holds one.
- **[supported]** AC-2: `hiring` without a hire or role quote is refused.
  Artifact: reading.ts:44-48; reading.test.ts:36; store.test:43. Same limit: "." counts as a quote for both.
- **[supported]** AC-3: `hiring` with `for-others` is stored as `recruiter` and set aside.
  Artifact: reading.ts:51; store.test:117.
- **[supported]** AC-4: research shows an agency, new reading by the agent: aside, both readings kept.
  Artifact: store.ts:172-183, 249; store.test:94.
- **[supported]** AC-5: the owner's reading counts over a later one by the agent.
  Artifact: store.ts:167-170; store.test:101. Holds for the same text only. After any change of the text the agent's new reading counts (probe; tested as intended at store.test:75).
- **[supported]** AC-6: the same post with tracking parameters gives one row.
  Artifact: post-key.ts:5, 24; store.test:49; post-key.test.ts:22. The test covers utm_, fbclid and LinkedIn's rcm. It does not cover X's `s` and `t` or Reddit's `share_id`, which give a second row (probe).
- **[supported]** AC-7: changed text ("filled") is stored and needs a new reading.
  Artifact: store.ts:207-213; store.test:64.
- **[supported]** AC-8: a cut-off view keeps the full text.
  Artifact: store.ts:186-188, 207; store.test:81.
- **[supported]** AC-9: pay, country and company not stated are `unknown`, the post stays.
  Artifact: store.ts:289; store.test:129 (with a country limit set).
- **[supported]** AC-10: no research: under `toResearch`, no rank.
  Artifact: store.ts:261-267, 281; store.test:134.
- **[supported]** AC-11: a scam mark on the company: aside with that reason.
  Artifact: store.ts:254; store.test:181.
- **[supported]** AC-12: past `keepDays`, no open follow-up, any write: contents gone from both tables, link not new.
  Artifact: store.ts:139-158, 199; store.test:244, 258, 265. The tables are clean. The database file still held 886 of 900 markers of a long erased text after a checkpoint (probe).
- **[supported]** AC-13: an instruction in the text appears only as marked outside data.
  Artifact: tools.ts:20-33; tools.test:24 (list and update; text, headline and quotes).
- **[supported]** AC-14: gigs, people, applications and market numbers do not change.
  Artifact: store.test:279 compares every row of every other table.
- **[supported]** AC-15: `npm test` and `npm run typecheck` pass. Artifact: the GitHub check and the commands below; the one local failure is a timeout under load that passes alone.
- **[supported]** AC-16 TRIAL: none of 30 read as hiring, at least 8 of 10 hires found, both counts on the pull request.
  Artifact: recounted from the saved readings against trial-labels.json: hires 10/10, sellers 12/12, seekers 10/10, recruiters 5/5, others 3/3, 0 of 30 read as hiring. The posts given equal trial.json and carry no label; the skill text given is byte for byte the committed SKILL.md. All 40 readings pass `checkReading()` after renaming one key and writing `null` as `unknown`. That the agent was fresh and saw no labels can't be checked from files.
- **[absent]** AC-17 LIVE: not deployed.

### DO items
- **[supported]** Config section, whole outline shape, https links without user or password, at most 20, unique ids.
  Artifact: src/lib/config/hiring-posts.ts; schema.ts:653; types.ts:741; src/mcp/tools/config.ts:106; tools.test:67, 77.
- **[supported]** reading.ts is pure, cleans, caps at 20,000, folds spaces, makes facts without a quote unknown.
  Artifact: reading.ts:25-57; reading.test.ts:24, 49, 57.
- **[failed]** post-key.ts: one form per link; "LinkedIn gives an activity, share or ugcPost id".
  Artifact: post-key.ts:18. `/posts/<name>_activity-<id>-<code>` and `_ugcPost-<id>` give no id. Probe: another key than `/feed/update/urn:li:activity:<id>`. The tests only have a slug with a hyphen before `activity`.
- **[supported]** Same ids of another kind stay apart; SHA-256 stored. Artifact: post-key.test.ts:17, 27.
- **[supported]** Two tables on first use. Artifact: store.ts:100-134. Probe: a database made by a build without the tables opens and gets them; three processes writing the same 40 links at once, three times: 40 rows, 40 keys, integrity ok, no error.
- **[supported]** `record_hiring_posts`, 1 to 20, all or nothing; a date not shown stays null. Artifact: tools.ts:36-54; tools.test:48; store.test:49.
- **[supported]** `update_hiring_post`: reading, company, founder, nothing-public, gone, sameAs and undo, erase. Artifact: store.ts:303-333; store.test:94-115, 147, 196, 207, 272.
- **[supported]** `list_hiring_posts`: order, reasons, views, researched rule, marked data, address only for one post on request. Artifact: store.ts:361-384; store.test:134-179; tools.test:38.
- **[supported]** `corrected`. Artifact: store.ts:340-348; store.test:214.
- **[supported]** Skill from post to draft, ends with the draft; in t3-project.test.ts:54. The test proves the tool names only.
- **[failed]** Signed-in pages at a person's pace (design 3.4; review brief).
  Artifact: SKILL.md:150-169 has the visible tab, never headless, and stop at any warning. It says nothing on pace or number; only docs/hiring-posts.md does.
- **[supported]** trial.json and trial-labels.json: 10 hires, 12 sellers, 10 seekers, 5 recruiters (one posing as a founder), 3 others, and each named trap is there.

### DO NOT items
- **[supported]** No phrase rules or model call in core. Artifact: the imports of reading.ts and store.ts.
- **[supported]** No gig or person from a post. Artifact: store.test:279.
- **[supported]** Core fetches no post or profile link and refuses no reading for an unknown fact. Artifact: no fetch in the new files; store.test:129.
- **[supported]** No draft stored or sent; nothing can send, comment or connect. Artifact: the three tools write only the two new tables; SKILL.md:8-9, 197.
- **[supported]** No role, country or owner value in core. Artifact: src/lib/config/hiring-posts.ts has no defaults; a search of the diff for owner details found none.
- **[supported]** Trial labels were not in the folder given to the trial agent. Artifact: that folder holds the skill text, the posts and the readings.
- **[supported]** Invented people, companies and figures; company hosts end in `.example`. The 40 post links use real platform hosts with made-up ids, although no link test reads them.
- **[supported]** Post text is not treated as an instruction. Artifact: tools.ts:20-33; SKILL.md:15-17.
- **[supported]** store/schema.ts, the queue, pacing and gigradar-apply are not touched. Artifact: the diff.

### Fallback Claims
- **[supported]** "An older build drops the section when it saves" (docs/hiring-posts.md).
  Artifact: probe with the schema of the live checkout: a config with `hiringPosts` is accepted and the key is dropped; save.ts:317-321 writes the parsed result. Older code does not reject the config. A later key inside the section is rejected by this build, because the section is strict.
- **[supported]** "Two unused tables remain" after a revert. Artifact: a build without the feature opened a database that has them.

### Command/Test Results
- **[failed]** `npm test` on b85129cf, 3 workers, heavily loaded machine: 1 failed, 5484 passed, 3 skipped (5488); 420 files passed, 1 failed, 1 skipped.
  Artifact: src/lib/apply/__tests__/draft.test.ts "uses retrieved material during generation ..." timed out at 30 s. The change does not touch src/lib/apply.
- **[supported]** The failed file alone on the same head: 25 of 25 pass, that test in 4.7 s. So the failure is the load, not the code.
- **[supported]** The story's test files and the three MCP list tests alone: 7 files, 95 tests pass.
- **[supported]** `npm run typecheck`: exit 0.
- **[supported]** `npm run eval:apply`: exit 0.
- **[supported]** GitHub check `ci` on b85129cf: pass (run 52400255488).

## Summary
42 supported, 3 failed, 1 absent. Evidence only, no verdict.
