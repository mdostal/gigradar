# Grill record 2: people-and-memory-split

```yaml
round_number: 2
unresolved_count: 27
design_revision: 2
```

**Source draft:** `design-discussion.md` (revision 2) and `research-brief-2.md`.
**Method:** read from code. Nothing was started and no trial was repeated.
**Revisions read:** gigradar 080cb20f base, mnemosyne c0d474e, rolodex origin/dev bdaa65a and `feat/mnemosyne-layers` (PR 72), cardea origin/dev ea7b2c9a8, suada origin/HEAD 5cfe1bf.
**Path roots:** gigradar paths are from that repo's root. Cardea paths are under `apps/receptionist/src/`. "Draft" means the design discussion, by line.

| Severity | Findings |
| --- | --- |
| Blocker | A1, B1 |
| High | A2, A3, B2, B3, B4, B5, C1, C2, D1, D2, E1, E3 |
| Medium | A4, A5, A6, B6, C3, C4, C5, D3, E2, F1, F2 |
| Low | F3, F4 |

## A. The twin's own database

**A1 (blocker). Pointing the career module at `twin.db` does not move it.** The draft says the module takes its database from outside, so it opens the twin "instead of being rewritten" (line 109). An injected default is used only when a call passes no database, and most callers pass the `gigs.db` connection.
- Evidence: `src/lib/experience-graph/storage.ts:26-30` returns `opts.db` first. `src/lib/experience-graph/store.ts:56-60` then creates the career tables on whatever connection it was given. The `gigs.db` handle is passed in `src/lib/episodes/consolidate.ts` (`decideConsolidationProposals`, `write = { db }`), `src/lib/career-graph/interview.ts:146-149`, `src/lib/career-graph/live-interview.ts:1201-1206` and `:1268-1274`, and `src/mcp/tools/career-graph.ts:207-218`.
- Effect: after the move, those paths would silently write a second career graph into `gigs.db`, with no error.
- Question: which callers change to carry two connections, and what makes a career write on the wrong connection fail?

**A2 (high). The two-database risk is wider than one approval, and "write the twin first, a crash repeats it" does not hold for interviews.** The draft names one approval (lines 278 and 294).
- Evidence: career rows and `gigs.db` rows share one transaction in the interview start, answer, confirm, reject and take-back paths (`live-interview.ts:729`, `:753`, `:1206`, `:1274`, `:1564`). Taking a turn back relies on each change recording whether it created the row (`live-interview.ts:1140-1163`, `:1210-1242`). A replay after a crash finds the row already there, records it as not created, and a later take-back leaves it behind. The approval id is also not part of any career write today.
- Question: do the interview tables move with the graph, and what is the recovery rule for confirm, reject and take-back?

**A3 (high). The draft does not say which existing data is the twin.** It lists facts, stories, voice, decisions and a source register (lines 113-119), but several of those have a home in `gigs.db` with ties to job data.
- Evidence: stories are `content_items` (`src/lib/store/content.ts:7-17`, written on approval in `consolidate.ts`). Facts are `applicant_answers` (`src/lib/store/answers.ts`), which the career graph also cites as evidence kind `answer`. Recordings are `episodes`, joined to interview evaluations and rounds by foreign key (`src/lib/store/interview-evaluations.ts:53-55`, `:96`) and read for introductions (`src/lib/store/intro-evidence.ts:2`). `career_gap_map` is keyed by node id (`src/lib/career-graph/gaps.ts:180-186`). Interviews store node ids (`src/lib/store/career-interviews.ts:122-160`). Tailored resumes store `graph:<id>` citations (`src/lib/store/tailored-resumes.ts:22-23`). The draft puts "our past answers" in GigRadar's instance (line 74) and facts in the twin.
- Question: for each of these tables, does it move, stay, or get a link, and which one home does an owner answer have?

**A4 (medium). "Nothing is overwritten" (line 139) is not how the graph works.**
- Evidence: a node is unique by kind and name. An upsert replaces its summary, attributes, dates and tier in place (`store.ts:342-381`). Replacing a node with a corrected one of the same name is refused (`store.ts:454`). Facets are overwritten (`store.ts:636-645`), and evidence and nodes can be deleted (`store.ts:713-754`).
- Effect: "what did we say in October?" cannot be answered for the commonest correction, a new level, summary or number on the same skill.
- Question: is history kept per fact in new tables, or is the promise narrowed?

**A5 (medium). The level mapping loses information and changes scoring.** The draft maps four names and turns rusty into "not fresh" (line 135).
- Evidence: `rusty` is stored in the same field as the level (`src/lib/experience-graph/schema.ts:104-109`), so a rusty skill has no known earlier level. Freshness is computed from the tier (`src/lib/experience-graph/freshness.ts:19-26`, `:62-77`), and the column has a database check on the old names (`schema.ts:140`). `architect` means designs with it and teaches it, which is a role, not only a depth.
- Question: what level does a rusty row get, and is this a display mapping or a table rebuild?

**A6 (medium). "Same transaction, sent after, nothing lost and nothing sent twice" (line 248) cannot be true as written.**
- Evidence: the twin's text files are edited by the owner by hand (line 115), so no transaction covers them. Send-then-mark can always send twice, which section 8's own "ignore repeats" admits (line 233). Mnemosyne writes a new note for each save until section 3 is built, so repeats show up as duplicates. Today's copy to memory runs after the local save in memory only and is dropped if the process stops (`src/lib/memory/index.ts`, `mirrorToMemory`).
- Question: what notices a hand edit, which process drains the queue when the dashboard, the scheduler and the MCP server all write, and is the claim "at least once, repeats ignored"?

## B. Privacy and who may see what

**B1 (blocker). The access table (lines 82-92) has nothing to enforce it.** It gives different rights to GigRadar, Suada and two modes of Cardea, but the twin is served by GigRadar's MCP server.
- Evidence: Cardea and Suada each start that server as a child process from a checkout (cardea `adapters/crm/gigradar.ts:74-81`; suada `packages/adapter-gigradar/src/config.ts:1-6`, `connection.ts`). `src/mcp/server.ts` registers every tool for every client and has no caller identity. Whoever can ask the twin a question can also read all jobs, mail, people and drafts, and can write. The same Cardea process is meant to get "all" with the owner and "only shareable" with an outsider, and nothing passed over the joint says which.
- Question: what proves the caller and the audience of a request, and where is the right checked?

**B2 (high). Feeding a history to Cardea before it speaks breaks its own rule and the draft's table.** Section 6 gives it the thread, the application, the card and matching stories (line 199). The table gives it that person's thread, shareable items and the card (line 88). The card includes "what not to pass on" and referral terms (line 187).
- Evidence: Cardea keeps contact-book data out of every prompt path, and its reason for a person's level never reaches a receptionist or a prompt (cardea `contracts/contacts-sink.ts:5-13`). Dispatch context is shown to the operator and never handed to a model (`dispatch/types.ts:7-11`, `dispatch/service.ts:15`). Caller id, address and name are claims by the other party.
- Question: which fields may enter a prompt for an outsider, who has proved to be whom, and does Cardea's rule change or does the history go to the owner only?

**B3 (high). Private words can reach the resume itself, not only its links.** The draft limits links and the employer page by visibility (lines 168-170) but lets any "proven" line be worded into the resume (line 166).
- Evidence: resume lines are assembled word for word from evidence passages (`src/lib/documents/tailored-resume.ts:7-13`, `:160-180`, `:235-250`), and a draft prompt receives the passages (`src/lib/career-graph/requirements.ts`, `careerGraphPromptBlock`). `career_evidence` has no visibility field (`schema.ts:188-199`). Evidence with no stance counts as direct whether or not the owner confirmed it (`store.ts:52-54`). Approving a recording's claim stores the transcript sentence as the passage (`consolidate.ts`, `apply()`). Private as the default would therefore also empty every resume built today, or be ignored by it.
- Question: may a private piece back a public sentence, who writes that public sentence, and what do existing evidence rows start as?

**B4 (high). Automatic indexing of recordings takes in other people's words and calls the refuse list cannot see.** "It claims nothing about the owner" (line 147) does not cover the other speakers. The refuse list is about folders (line 92).
- Evidence: the intake lists every meeting the account can see, including ones owned by others (`src/lib/episodes/circleback.ts:217`), and stores every speaker's lines, notes and participants (`circleback.ts:262-282`). A recording has no folder, so a family or medical call would be indexed. Suada's adapter treats any owner-confirmed passage as the owner's own words and imports it (suada `packages/adapter-gigradar/src/mapping.ts:27-31`, `:52`), so "names removed" (line 90) does not hold for a confirmed passage that quotes someone else.
- Question: what decides, per recording, whether it is indexed, whose words go in the summary, and how a call is kept out?

**B5 (high). There is no forget.** Grill 1 raised this for people (U2). Revision 2 drops it and adds more copies.
- Evidence: Cardea can erase a call's recording and record (cardea `data-handling/recordings.ts:50-80`), and Rolodex deletes a card's history with it. The twin's register, passages, resumes, evidence pages, GigRadar's outreach row, and levels 1 to 3 would keep theirs. Neither GigRadar memory plug-in can remove (`src/lib/memory/index.ts`, `mirrorRemovalToMemory`; `plugins/mnemosyne/index.mjs` has no `remove`). Section 8 has no delete message except to a program's own instance.
- Question: when a person or a recording is removed, which program starts it, which copies go, and what stops the next sync from bringing them back?

**B6 (medium). The employer page has no story for how it is seen or taken back.** Line 170 says only what is on it. "May be described" and "that client may be named" are two permissions, and the evidence record has one three-value mark (line 143). The table uses a fourth word, "shareable" (line 88).
- Evidence: nothing in GigRadar serves a page to outsiders. Employer and client are plain graph nodes with no naming permission (`schema.ts:16-33`).
- Question: is it a file or a hosted page, who can open it and for how long, and where is the permission to name a client stored?

## C. Mnemosyne: what the kit does today

**C1 (high). Level 3 has no store in a local instance, and section 3 does not list it.** The four faults to fix (lines 98-101) leave out links.
- Evidence: the graph routes wrap the external `swarm-memory` program and are read-only (`src/engine.mjs:755-800`). The brief itself records "Code graph on the local store: not available there". The one local link store is inside spaces and allows only person, company, file and conversation nodes, in four pairings (`src/people.mjs:97-122`), so skill to project to proof cannot be stored.
- Effect: "an index that is the link to people" is one of the four things the owner asked for by name.
- Question: is a general link store new work in Mnemosyne, or does level 3 come from each program's own database?

**C2 (high). Meaning search needs an embedder, and the draft never says which.** With none set, level 2 is word search only, the same as level 1.
- Evidence: `src/embedded/config.mjs:18-28`: provider defaults to none; `openai` sends text to a hosted service, `ollama` is local. `src/embedded/engine.mjs:134-147` embeds stored text on the first recall.
- Effect: the twin's level 2 holds what was said in recordings. A hosted provider sends other people's words out. The memory cost in section 10 does not include a local model.
- Question: which provider for which instance, and does the twin refuse to start with a hosted one?

**C3 (medium). The brief misses parts of Mnemosyne that already answer some of its faults.**
- Evidence: recall takes `min_score` (`src/server.mjs:621`, `:781`). It filters only the meaning side (`src/embedded/engine.mjs:152`), so an unrelated word hit still passes. `/remember` takes `source_ref`. Spaces have keys with read and write levels, record replace, delete and forget (`src/spaces.mjs:1-22`, `src/server.mjs:642-658`). "One token opens all" (line 269) is therefore true of scopes, not of the kit. Spaces were built for exactly the wall the draft wants.
- Question: is the level work built on spaces, on scopes, or as a third mechanism, and why?

**C4 (medium). "Level" already means two other things in Mnemosyne.**
- Evidence: `lib/mnemosyne/memory-levels/levels.ts` defines levels 0 to 4 as rules, repo overlay, graph, vector and files, quoting the owner's own words. A space key's `read_levels` are privacy levels. The draft numbers 1 to 4 as quick, subject, links and record. `GET /memory-levels` would answer a different list.
- Question: is this a new axis, a renaming of the existing one, or a mapping onto it, and what is each called in the manifest?

**C5 (medium). One instance per program removes a wall GigRadar has now.** The draft merges GigRadar's memory into one instance and one manifest (lines 71-76, 99).
- Evidence: GigRadar's plug-in requires separate services for private, intake and calendar, each with its own token, and refuses shared origins (`plugins/mnemosyne/index.mjs:10-17`, `mnemosyne.layers.yaml`). Scam notes come from strangers' mail and are readable by Cardea; calendar rules are read-only and for one purpose. Job text and mail are also written by outsiders and would sit beside owner-confirmed notes in level 2, with no label for that.
- Question: are the three services dropped, and how is outsider text marked in a hit?

## D. Rolodex and the door

**D1 (high). A door in Rolodex does not stop the paths that make cards today.** Line 185 says GigRadar and Cardea cannot go around it.
- Evidence: a Google pull creates a card for every unmatched Google contact (`src/lib/google-sync.ts:483-500`). The desktop form (`src/shell/server.ts:675`), the MCP upsert (`src/mcp/server.ts:193`) and accepting a proposal (`src/serve/adapter.ts:281`) all write directly. None carries a reason or a one-pager, and the service contract has no field for either. The operator's local agent reaches the same MCP tool.
- Effect: this is the owner's main complaint about Rolodex, and the next Google sync undoes the rule.
- Question: is the rule a refusal at the store, a state on the card, or a check on two callers, and what happens to a Google pull?

**D2 (high). Grill 1's Rolodex blockers are still true and revision 2 does not mention them.**
- Evidence, each still in origin/dev:
  - Cardea writes only to its own client scope (cardea `adapters/contacts-sink/rolodex.ts:4-6`), the desktop writes to the local scope, and matching stays inside one scope. One person met by two programs is two cards (H2).
  - A caller that can write loses every read, and GigRadar may write only introductions (`src/serve/server.ts:38-48`, `src/serve/config.ts:70-95`). So neither program can both offer a person and ask "may I contact them?", and Cardea cannot read the card line 88 gives it (H5).
  - An offer gets a new id, and the caller cannot read the outcome (H4). Section 5 says the GigRadar row "keeps the card's link once someone is let in" with no way to learn it.
  - An immediate write to a matched card can rename a different person and replace list fields (H3).
- Question: which of these are in this epic, and what does a caller receive when a person is accepted, merged or refused?

**D3 (medium). The contact check has inputs that do not exist and answers that are not listed.**
- Evidence: GigRadar has no opt-out store; the only matches in `src` are mailing-list headers. Blocks come from incidents (`src/lib/store/incident-log.ts`). In PR 72 a card with no tier is `outsider` (`src/memory/trust.ts`), and the check is not offered over the service. The draft names "hold" and "new, not known" but not the full set, their order, or how the owner's closeness maps to Rolodex's tiers (grill 1, V1 and U4).
- Question: what are the answers, in order of strictness, and what does each do to a draft?

## E. Cardea and Suada

**E1 (high). Handing over an inbox cuts off GigRadar's application tracking.** Line 201 moves mailboxes one at a time to Cardea; section 8 sends back sent, replied, booked, opted out and scam.
- Evidence: GigRadar reads mail for confirmation, rejection, interview, assessment, offer and closed (`src/lib/inbox/outcomes.ts:5-32`), and the same sweep feeds needed answers, scheduling, people, interview debriefs and receipt filing. Cardea's outcomes exist only for people in a dispatch it was given (cardea `dispatch/types.ts:30-42`, `dispatch/service.ts:145-160`). An employer's reply to an application belongs to no dispatch. The draft also contradicts itself: only one program may read a mailbox, yet it must run a week "with the same results", which needs two readers.
- Question: which message carries job mail back, who classifies it, and how is the week compared?

**E2 (medium). "GigRadar sends the list, Cardea sends in its own mode" leaves out what the owner will meet.**
- Evidence:
  - A dispatch has one wording for everyone and fills in only the name (cardea `dispatch/types.ts:126-131`, `:180`). A message written for each person needs one dispatch each.
  - Submitting creates an approval at the terminal, and each text is approved again (`operations/ops/dispatch.ts:6-11`). With GigRadar's own approval that is three.
  - Cardea never sends on LinkedIn; the owner sends by hand (`dispatch/service.ts:201-204`).
  - `booked` and `opted_out` are typed in by a person (`dispatch/types.ts:24-28`, `:46`), so they do not come back by themselves.
  - An opt-out is found only through an earlier dispatch in the same receptionist's file (`dispatch/service.ts:181-187`). No operation takes one from GigRadar. `outreach.mark` means "another tool has this person" and is per receptionist.
- Question: where is the single approval, and what receives and returns an opt-out for every receptionist?

**E3 (high). Suada cannot send a second level for the same skill, and its result has no place for a level or proof.**
- Evidence: a write-back already sent for a concept and stage blocks any later one (`packages/core/src/writeback/index.ts:64`, `:77-88`). A stage is collected once and then returned unchanged (`packages/core/src/stages/index.ts:55-61`). The message carries a statement and two link types (`packages/core/src/adapters/contract.ts`, `learning.writeback`): no level, test, date fields or pictures. The receiver, `upsert_career_node`, marks everything owner-confirmed (`src/mcp/tools/career-graph.ts:211-212`), so any agent's call counts as the owner's yes, in the field the draft reserves for the owner (line 133). Test kinds are recall, explain, apply and code (`packages/core/src/questions/types.ts:4`); there is no file, photo or criteria storage (`store/migrations/0001-initial.ts`). `twin.*` (line 109) has no tool that accepts a result, and Suada refuses to run without the current tool names (`gigradar-types.ts:13`, `adapter.ts:35-45`).
- Effect: entry to intermediate would go through once. Intermediate to advanced, or a refresh after fading, would send nothing.
- Question: what is the new Suada record for a level attempt, and what does the twin accept, from whom?

## F. Contradictions, distortions and size

**F1 (medium). Two programs own the skill level.** Section 1 says Suada's record is the skill chart. Section 4 stores level, tested and freshness in the twin. Section 7 says the chart shows both, and section 9 says that with Suada off the chart still shows its last result. The code also keeps two fading clocks: GigRadar's freshness and Suada's review dates (`freshness.ts`; suada `review` table).
- Question: which program draws the chart, which one holds the current level, and whose clock says "faded"?

**F2 (medium). Section 9 has no row for GigRadar off, and it is now the single point.** It serves the twin (line 109), holds outreach and opt-outs, and is how Cardea and Suada reach the owner's facts. The owner asked for the twin as its own section.
- Evidence: the draft's table (lines 252-258) lists the other five. Cardea treats a GigRadar failure as "did not answer" (cardea `adapters/crm/gigradar.ts:9-11`).
- Question: what can Cardea say, and what can Suada record, with GigRadar stopped?

**F3 (low). Parts of the draft can be cut or are described as live when they are not.**
- Level 1 repeats what each database's own search does, and that search is already the fallback (line 254). Stopping on one exact match (line 57) also hides the links: asking for a company opens its record and never shows who we know there.
- The outreach merge counts four places (line 175). The funnel batches have no caller outside tests: only `src/lib/store/funnel.ts` imports `src/lib/funnel/`. "Two joints are broken today" (line 203) describes unused code on one side. Networking rows also include events, panels and posts with no person (`src/lib/store/networking.ts:7`, `:49-60`), which do not fit the steps, and warm leads are tied to one job and hold outcomes the steps lack: declined and referred (`src/lib/store/warm-leads.ts:22`).
- The brief says nothing uses the times in a recording. The interview judge does (`src/lib/episodes/interview-judge.ts:42-44`, `src/lib/store/interview-evaluations.ts:25`).
- Cardea does not keep "one file per receptionist" for memory (line 80). Caller memory is install-wide (cardea `store/migrations/install-memory/0001_init.sql:1-4`).
- Question: which of level 1, the funnel code and the networking events does the first useful slice need?

**F4 (low). The plan files do not match this revision.** The draft points to `delivery-plan.md` and `epic.yaml` for its slices (line 321). Both still describe revision 1: a contacts plug-in, twin layers in a shared Mnemosyne, and three repos. Nothing there covers the twin's database, evidence and resumes, Cardea outreach, inbox moves or Suada. The draft also says answers to the first review are in this file (line 3); they are not, and no other file answers grill 1 item by item.
- Question: which of grill 1's 26 items are answered, dropped on purpose, or still open?

## What the owner asked for, checked

| Asked | In the draft |
| --- | --- |
| Mnemosyne as a kit, an instance per program, several levels | Yes. The links level has no store yet (C1) |
| GigRadar index of jobs, skills "and everything else" | Partly. Level 2 lists jobs, answers and what worked. Applications, mail and calls about a company are not in it (lines 73-76) |
| Twin as its own section, stored as files, database and skill map | Yes on paper. What moves is not stated (A1, A3) |
| Call back to anything that happened | Partly. Corrections overwrite today (A4), and deletion is undefined (B5) |
| Resume with links, data and evidence from discussions | Yes. The path from private words to public lines is open (B3) |
| Rolodex only for people really known, with one-pagers | Yes. Existing paths ignore the rule (D1) |
| Outreach as a list, people promoted | Yes. The promotion cannot report back (D2) |
| Cardea does inboxes and passes results back | Partly. Job mail has no way back (E1) |
| Suada grows the skill chart, across the board | Partly. The loop works once per skill (E3), and ownership is split (F1) |

## Grill 1 items that still matter

- Not mentioned in revision 2: V1, H2, H3, H4, H5, H6 (who really spoke; now also E3), H7, H14 (labels on outsider text; now also C5), U2 (forget).
- Made smaller by the new shape: H1, H11, H12, H13, U1, U6, U7, P2, because people are promoted one at a time and not synced.
- H9 stays open: `src/lib/people/index.ts` still copies each person to a second memory on save when the backend does not filter by kind (`src/lib/memory/index.ts`, `onExternal`). A GigRadar instance with "ids only" in level 3 needs that path closed.

## Out of scope

This record states problems and asks questions. It proposes no fixes.
