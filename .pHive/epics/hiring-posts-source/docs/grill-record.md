# Grill Record — hiring-posts-source

**Source draft:** `design-discussion.md`, revision 1, at 3242bbe0 (lines below refer to it), with outline and twelve stories
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** present (research brief, section 7)
**round_number:** 1
**unresolved_count:** 0
**Generated:** 2026-12-28

The grill was asked to answer its findings and revise the plan, which the skill normally leaves to the planner. So each finding has an answer. The count is what stays open after the revision. Revision 2 has not been grilled by anyone else.

## Summary

- Vocabulary mismatches: 1 finding
- Hidden assumptions: 7 findings
- Unresolved tensions: 4 findings
- Convention violations: 3 findings
- Posture mismatches: 2 findings
- Result: 12 stories became 5, 7 tables became 3, 15 tools became 6

## Vocabulary mismatches

- **V1 — "approved" and "hand over" have two meanings.** The draft uses its own contact states and its own approval id, beside warm leads and PANT-3743.
  - Evidence: outline Part 4 (`contacted`, `talking`, `closed`; `hiring_post_drafts` with approval id). `gr-04-may-i-contact` already names the answers blocked, hold, new, known.
  - Answer: holds. **Changed:** those four words are used. A post has only `open`, `aside`, `gone`, `erased`. Contact and outcome are read from networking.

## Hidden assumptions

- **H1 — Phrase rules are the right reader** (lines 57-66, weakest assumption 1).
  - Evidence: the run's agent reads the post before core does. The rules would be a second, weaker reader, and their goal accepts missing 3 of 10 hires. Nothing is sent without the owner, so a wrong post costs a glance and a missed hire costs the job.
  - Answer: holds. **Changed:** rules, phrase config, agent-only-on-`unclear` and the CI eval are gone. The agent reads; core refuses a hire without word-for-word quotes for the hire and the role.
- **H2 — 160 invented posts can show 0.90 precision** (lines 62-68).
  - Evidence: recomputed. At 70% found, one wrong in 120 gives 0.93 and two give 0.88. The 95% range for one in 120 reaches 4.6% wrong, which is a precision of 0.72. So a pass doesn't show 0.90. The posts are invented too.
  - Answer: holds. **Changed:** a blind trial of 40 posts with a fresh agent, none of 30 others read as hiring and 8 of 10 found. The point estimate is above the old marks, and the plan says it is a smoke test with a true error rate of up to about 10% possible. The measured thing is now the reader that is really used. Not kept: a check on every pull request. The skill can change without a new trial, unless the story that changes it repeats it.
- **H3 — The stop rule decides** (line 68).
  - Evidence: 20 shown and judged posts need nearly 200 posts read, at 1 in 7 and 70% found. No draft would exist before that. A reader that is truly 70% right falls under 60% in 11% of cases and passes 80% in 24%. 60 to 80% had no rule. Hacker News posts would fill the count and flatter it, as the draft says itself.
  - Answer: holds. **Changed:** drafts come first. The review is after four weeks or 20 answers, has a rule for the middle, and also stops the searches when fewer than 2 real hires came.
- **H4 — A post as a gig fails for ten reasons** (lines 33-45).
  - Evidence: two are wrong. `incremental` sources are never marked as gone (`runner.ts:643`), and `visibleBrowserOnly` keeps research off the signed-in page (`public-info.ts`). The cost named in line 49 is wrong as well: networking follow-ups show in the due list and daily brief (`application-due.ts:205`, `daily/actions.ts:232`).
  - Answer: the decision stands on three reasons: no form to queue, false listing numbers, false matches against real applications. **Changed:** the wrong reasons are gone.
- **H5 — A handle finds the person** (line 100, hp-08).
  - Evidence: `normalizeHandle()` trims and lower-cases only (`people.ts:212`). `remember_person` stores a LinkedIn link as typed; `recordNetworkConnection()` uses one form. `knownScam()` compares as typed (`screen.ts:10`). A founder already on record, or marked as a scam, could be missed.
  - Answer: holds. **Changed:** hp-02 brings both sides to one form, with acceptance criteria.
- **H6 — A post stays as it was first read** (hp-02 kept a longer text only).
  - Evidence: a founder who edits the post to "filled" makes it shorter, so the edit was ignored. Nothing covered a removed post. The agent could judge only `unclear` posts, so it could not take back `hiring` when research showed an agency.
  - Answer: holds. **Changed:** new text replaces old and asks for a new reading, except a cut-off view. There is a `gone` state, the post is opened again before a draft, and the agent may correct itself. The trial has a recruiter who poses as a founder.
- **H7 — One open message per person is enough** (line 100).
  - Evidence: two people at one company, or one founder on two platforms, pass that check. Company holds and running interviews were not read. "Already applied here" was only information in the ranking.
  - Answer: holds. **Changed:** the check in design 3.6 covers person, company, holds, scam marks, warm leads and applications. `maybeSameAs` points to the same founder elsewhere. The message thread is read in the tab, because messages sent by other means are not on record.

## Unresolved tensions

- **U1 — "Go after such posts soon" against twelve stories in a row.** The first draft came in story 9, behind Hacker News and the stop rule.
  - Answer: holds. **Changed:** `research_public_info` and `search_people` exist today, so hp-01 reaches a researched draft with one store, three tools and a skill. The old first slice gave verdicts and stored nothing; it served the measure.
- **U2 — Outreach in one list against new contact tables** (line 104).
  - Evidence: `people-and-memory-split`, design section 5: everyone we might write to is in the outreach list "and nowhere else". The draft added contacts, routes and drafts, and wrote a networking row as well. Drafts would stand a third time in `outreach_messages`.
  - Answer: holds. **Changed:** those three tables are gone. Networking and the people timeline hold contacts, so `gr-02` takes them over. Only the approval route holds drafts.
- **U3 — "Text is deleted after 90 days" against what stayed** (line 105).
  - Evidence: only posts set aside were covered. Texts of hires stayed for good. Quotes in verdicts, facts and judgements, the link with the author's name in it, and sightings stayed. Real posts were exported to a fixtures folder, outside any deletion. Nothing was deleted in a week without writes.
  - Answer: holds. **Changed:** every post is erased after `keepDays` unless a follow-up is open, quotes and link too. The key is one-way, the export is gone, a visit is recorded and cleans up in empty weeks, one post can be erased at once, and the docs name backups. A person is created only when something was sent.
- **U4 — A signed-in search per run against plt-12.** plt-12 plans due searches with visits, `needs-login` and `blocked` for job boards (`search.highPay`, `source_runs.search_id`).
  - Answer: partly. Waiting for plt-12, which is far down its list, would block the owner. **Changed:** hp-03 uses the same outcome words and has a small visit table for the daily limit. Joining both lists is a named follow-on. This is the one accepted overlap.

## Convention violations

- **C1 — The owner opens the searches** (lines 74, 99, 137).
  - Evidence: decided by the orchestrator: the owner's standing rule lets an agent read signed-in pages in the visible tab.
  - Answer: **changed.** The `reader` setting, the owner question and the "owner hands over" mode are gone. hp-03 is now the LinkedIn story, has daily limits enforced by core, one plain note on the account risk, and a pause of a day after a block. hp-01 opens the post and thread in the tab.
- **C2 — "No LinkedIn reader in core" as a general statement.**
  - Evidence: `linkedin.ts` and `linkedin-feed.ts` read job pages by themselves, the second with a stored session and `attended: false`.
  - Answer: the rule is stated for this feature only. Nothing changes for those sources here.
- **C3 — Files outside the story's reach.** plt-12 also edits `mcp/tools/config.ts`, which the brief missed. PANT-3743 is committed (40334674), not uncommitted as the brief says, and still being edited.
  - Answer: **changed** in brief and design. The remaining conflicts are one line each, in hp-01.

## Posture mismatches

- **P1 — An own reader for one site.** hp-05 (Hacker News) was built because it was allowed, not because the roles are there. The draft doubts it itself (weakest assumption 4).
  - Answer: holds. **Changed:** removed. The thread can be a configured search. The reader comes back if one thread gives 3 or more real hires.
- **P2 — Tools that repeat tools.** `file_hiring_message` repeats `file_outreach`, `link_hiring_post` and `close_hiring_post` repeat `update_networking_opportunity`, `research_hiring_post` repeats `research_public_info`.
  - Answer: holds. **Changed:** all four are gone. Lost with the research hook is the core check of the founder's quote on the company page; the note now carries the link and is marked as read by the agent.

## What became of the twelve stories

| Revision 1 | Now |
|---|---|
| 01 check, 02 keep, 03 facts, 07 research and rank, 09 draft | hp-01 |
| 04 same need | same link in hp-01, the rest in hp-02 as a hint instead of an 85% rule |
| 12 results | follow-up and outcome in hp-02, counts per search in hp-03 |
| 06 search list | hp-03 |
| 08 routes and 11 comment | hp-04 |
| 10 approval | hp-05, without its own hand-over tool |
| 05 Hacker News | follow-on with a condition |

Two old criteria were dropped with the code they tested: core no longer checks a comment for addresses, links and pay, because the owner posts it by hand; and "the filed text equals the draft byte for byte", because the passkey covers the exact text and `outgoing()` may clean it before filing.

## Claims about existing code

All 26 file and line references in the brief were opened and point to the right place. Wrong or incomplete: delisting, research gate, visibility (H4), handles (H5), the state of PANT-3743 and the files of plt-12 (C3), and that a networking row can link any gig (only a recorded application, `networking.ts:54`).

## Notes

For the pull request of PANT-3743, not for this epic:

- `fileDraft()` passes recipients to `knownScam()` as typed. A LinkedIn address with `https://www.` does not match a stored `linkedin.com/in/...`, so a marked person can pass.
- `fileDraft()` checks a company only through `gigKey`. Outreach without a gig is not checked for a marked company.

hp-01 is large: 21 files, most new or one line. Cutting it would give a list without a draft, which was the fault of the first plan.

## Verdict

**Ready after the changes made.** hp-01 can start. hp-05 waits for PANT-3743. Whether enough real hires turn up is unknown, and only hp-03 can show it.
