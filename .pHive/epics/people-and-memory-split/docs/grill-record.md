# Grill Record — people-and-memory-split

**Source draft:** .pHive/epics/people-and-memory-split/docs/design-discussion.md (draft 1)
**CONTEXT.md substrate:** present
**inconsistency_risk_signals:** present
**round_number:** 1
**unresolved_count:** 26
**Generated:** 2026-12-26T15:16:10-06:00

Evidence is from `origin/dev` of each repo (gigradar 080cb20f, rolodex bdaa65a) and rolodex `origin/feat/mnemosyne-layers` (PR 72). Read from code; nothing was run.

## Summary

- Vocabulary mismatches: 2 findings
- Hidden assumptions: 14 findings
- Unresolved tensions: 7 findings
- Convention violations: 1 finding
- Posture mismatches: 2 findings

## Vocabulary mismatches

- **V1** — "Warm" is two unrelated scales, and the draft never maps them. GigRadar's owner-set tier is close / warm / acquaintance / dormant / never-met. PR 72 reads only `contact_memory.trustTier` (insider, active-client, warm-peer, partner, outsider, blocked-scam).
  - Draft location: lines 49 and 51 ("How they are known, warmth", "returns blocked, hold, warm (with a path) or cold")
  - Reference: gigradar `src/lib/store/people.ts:103`; rolodex PR 72 `src/memory/trust.ts:33-36`, `src/sync/gigradar.ts:99-124`. A card with no trust tier defaults to `outsider`, so a person the owner called "close" is `known-cold` with `cold-ok` when no intro path or flag exists. In PR 72 "warm" means an existing relationship; the path belongs to the intro case.
  - Question for planner: What is the mapping, who writes the trust tier, and what does `check` say for an imported person who has a warmth but no trust tier?

- **V2** — "Handle" means different things. GigRadar uses one list of free-form channels (email, phone, LinkedIn, any board id). Rolodex has separate emails, phones, and a closed handle enum: linkedin, x, github, site, other.
  - Draft location: lines 37, 57, 61, 64
  - Reference: gigradar `src/lib/trackers/threads.ts:81` (channel is the tracker id), `people.ts:54,867`; rolodex `src/lib/handle.ts:4,17`, `src/lib/dedupe.ts:36-41`. A board handle can only go as `other`, which loses the board, so the same username on two boards becomes one identity key. LinkedIn is stored as `linkedin.com/in/x` on one side and `https://www.linkedin.com/in/x` on the other, so a round trip can add a second handle.
  - Question for planner: What is the exact, reversible mapping per channel, and which channels do not cross?

## Hidden assumptions

- **H1** — Draft assumes the contacts-slot contract can carry GigRadar's person. It cannot.
  - Draft location: lines 37, 48, 49
  - Evidence: rolodex `src/serve/contract.ts:86-106` has no warmth, how-known, shared context, connection degree or last-contact field, only free-text `notes` and `tags`; `:121-131` gives an interaction only contact, time, free channel, summary and follow-up. Compared with gigradar `people.ts:77-107`, outcome and gig key have no field; the kind fits only if it is encoded in `channel`. Company-only or application-only interactions cannot be logged because `contactId` is required. `at`, title, org and several emails do carry.
  - Why this matters: "Rolodex wins" over fields it does not hold would refresh them to empty. Warm leads derive readiness from how-known and warmth (`src/lib/store/warm-leads.ts:113-115,150-153`), so ready leads would fall back to needs-context.
  - Question for planner: Is the contract extended (and in pantheon-v2 first), or do the relationship fields stay GigRadar-owned?

- **H2** — Draft assumes one card per person across programs. Scopes prevent it.
  - Draft location: lines 13, 78, 86
  - Evidence: Cardea can write only `client:<install>` (rolodex `src/serve/config.ts:87-118`, cardea `contacts-sink/rolodex.ts:8-9`). The desktop app, MCP and CLI are fixed to `user:local` (`src/lib/local-scope.ts:12`), while the runbook grants GigRadar `user:owner`. Dedupe runs inside the write scope only and a card never changes scope (`src/lib/store.ts:330-335`). `get` returns one card's interactions, not those of its `same_as` cards.
  - Why this matters: the live test on line 86 cannot pass; one person met by Cardea and GigRadar is two cards with two histories. Question 3 covers the desktop and service only, not Cardea.
  - Question for planner: Does "one card" become "one linked group read as one", or does something move a Cardea card into the owner's scope?

- **H3** — Draft assumes matching on a handle is the safe rule. Rolodex silently updates the matched card, and list fields are replaced.
  - Draft location: line 61 ("Match on a handle only")
  - Evidence: an immediate upsert takes the first card sharing any email, then phone, then handle, and overwrites its name, org and role (`src/lib/store.ts:377-413`). There is no conflict error. GigRadar throws in the comparable case (`people.ts:371-375`). A shared recruiting inbox or switchboard number therefore renames one person to another. Sent emails, phones and handles replace the stored lists (`store.ts:402-405,1375-1385`), so sending GigRadar's subset deletes the rest.
  - Question for planner: What stops an owner-credential write from overwriting a different person, and how are identity lists added to instead of replaced?

- **H4** — Draft assumes a write returns a stable `contact_id`. A queued write does not.
  - Draft location: lines 37, 39, 41
  - Evidence: a proposal gets a fresh random id even when it updates a known card (`src/serve/adapter.ts:503-505`); accept publishes under `updateId` (`adapter.ts:273-281`). A caller may not read reviews or proposed records (`server.ts:37-46,172`), so it cannot learn the outcome. Accept skips dedupe (`reviewed: true`), so it can create a second card. Merge keeps both cards joined by `same_as` (`docs/review.md:35-39`). A log for an unaccepted person is refused, so the outbox row waits on a human.
  - Question for planner: How does GigRadar learn accepted, merged or rejected, and what happens to outbox rows behind a proposal that is never decided?

- **H5** — Draft assumes "a write grant" is a small addition. The grant model is either-or.
  - Draft location: lines 41 and 70
  - Evidence: a caller with `write` may only submit and loses every read; a reader with `intros` may write only intros (`src/serve/server.ts:41-47`). The callers file accepts only the literal id `gigradar`, so a `gigradar-auto` entry stops startup (`src/serve/config.ts:89-97,105-107`). "Accepted at once" itself is supported: `ROLODEX_AUTO_ACCEPT` keyed by caller and scope (`adapter.ts:178-181`).
  - Question for planner: Is the caller model being redesigned for read plus write, and is that sized in the Rolodex story?

- **H6** — Draft assumes the credential proves the owner spoke.
  - Draft location: line 41 ("a sweep cannot promote itself")
  - Evidence: both credentials would sit in the same GigRadar process and config; its own code picks one. The owner, an agent over MCP and the dashboard all reach `rememberPerson()` with a free-text `source` (`src/mcp/tools/people.ts:50-60`), and the mail sweep calls the same function (`src/lib/people/inbox.ts:81`). `people` has no origin column.
  - Why this matters: an agent's `remember_person` would be auto-accepted as the owner's word.
  - Question for planner: What recorded fact marks a write as the owner's, and is the claim reduced to "a convention inside GigRadar"?

- **H7** — Draft assumes a stable source reference gives idempotency. It gives first-write-wins for logs and a comeback after deletion.
  - Draft location: line 39
  - Evidence: replaying a log reference returns the old row and ignores new text (`store.ts:869-875`); replaying a proposal does the same (`src/lib/review.ts:48-58`). GigRadar changes interactions after recording them (`trackers/threads.ts:95`, and gig merges). Deleting a card drops its references by trigger (`src/lib/provenance.ts:62-63`), so a pending or repeated save recreates a deleted person. A reference that now resolves elsewhere is a 409 that retrying never clears.
  - Question for planner: Is the reference per person or per change, how are corrections sent, and what makes a 4xx terminal?

- **H8** — Draft states Mnemosyne serves reads without a token on a wide bind. Current code refuses them.
  - Draft location: lines 65 and 90 ("close the open port" is step one)
  - Evidence: mnemosyne `SERVICE.md:75-79` and `src/api-auth.mjs` (`localPeerCheck`, `noLocalPeer`): with no token and a non-loopback bind, every non-public route answers 403, loopback included. The remaining gap is a loopback bind behind a plain TCP forwarder (`SERVICE.md:81-90`). The always-wide bind is Rolodex's (`src/serve/config.ts:55`).
  - Question for planner: Is an old Mnemosyne build deployed, or is the risk really the forwarder or Rolodex's bind? What does step one actually do?

- **H9** — Draft assumes retiring people from `sync_memory` stops people reaching Mnemosyne. A second path copies them on every save.
  - Draft location: line 53
  - Evidence: `src/lib/people/index.ts:93,345-353,387` mirrors each person, company and interaction live. Only a backend with `accepts` blocks it (`src/lib/memory/index.ts:195`); `memory-http` has none. Neither memory plug-in implements `remove`, so `forgetPerson` cannot erase earlier copies.
  - Question for planner: Is the live mirror removed too, and what happens to copies already sent?

- **H10** — Draft presents the twin layers as something to use. They do not exist.
  - Draft location: line 53
  - Evidence: gigradar `mnemosyne.layers.yaml` declares career, company-positioning, pipeline-learnings, scam-forensics, calendar-rules and local answers. There is no stories, voice, decisions, preferences or lessons layer, and `accepts` refuses unknown kinds (`plugins/mnemosyne/index.mjs:40-43`). The plug-in also needs a distinct origin per service (`:11-17`).
  - Question for planner: Who defines, scopes and fills the new layers, and is that this epic?

- **H11** — Draft assumes facts, notes and a bare last-contact date can cross as interactions.
  - Draft location: line 48
  - Evidence: in Rolodex any later interaction closes an open follow-up (`src/lib/followups.ts:59-68`) and resets "going cold" (`store.ts:811-818`). GigRadar deliberately excludes facts and notes from contact dates (`people.ts:153,548`). There is no last-contact field, and a log needs a non-blank summary, so the date can cross only as an invented interaction.
  - Why this matters: saving a fact would silently cancel the owner's reminder.
  - Question for planner: Where do facts, notes and last contact live in Rolodex without counting as contact?

- **H12** — Draft assumes the change is small because `people` stays. The write points are synchronous, inside transactions, and below the people layer.
  - Draft location: lines 17, 28, 39
  - Evidence: warm leads, networking, trackers and episodes call the store functions directly (`warm-leads.ts:331,367`, `networking.ts:113`, `trackers/threads.ts:78-84`, `episodes/consolidate.ts:352-390`), so an outbox hook in `src/lib/people/` misses them. A network drain cannot run inside those transactions. The research brief's caller list omits other readers: analytics/approach, incident-log, intro-evidence, inbox-actions, gig-merges and the inbox pages. There are seven foreign keys in six tables, not six.
  - Question for planner: At which layer is a row enqueued so that every writer is covered in the same transaction, and which async step drains it?

- **H13** — Draft assumes a refresh exists. The contract has no change feed.
  - Draft location: lines 37 and 64
  - Evidence: no changed-since or cursor; `search` caps at 500 (`contract.ts:318`), so refresh is one `get` per linked person. `get` returns null for deleted, moved and unreadable alike (`adapter.ts:406-414`, `src/lib/scope.ts:39-42`).
  - Question for planner: What triggers a refresh, at what cost, and what does the local card do on null?

- **H14** — Draft ignores Rolodex's trust labels.
  - Draft location: lines 37, 48, 55
  - Evidence: a guest-sourced card may have no plain name, only `untrusted.name` (`contract.ts:107-110`). Later plain edits do not clear a label (`src/lib/untrusted.ts:37-43`). Interaction summaries have no label; Cardea withholds guest text for that reason (`contacts-sink/rolodex.ts:18-20`). GigRadar would send inbound call and board text there and read it back into drafts.
  - Question for planner: Where does the local card keep the label, and how does inbound text stay marked as untrusted on both sides?

## Unresolved tensions

- **U1** — Draft surfaces both "Rolodex wins" and "GigRadar edits go out later" without ordering them.
  - Draft location: lines 37, 39, 62
  - Tension: a refresh before the drain erases an edit the owner just made in GigRadar's UI or MCP; a late drain overwrites a newer Rolodex edit, because upsert has no version precondition. Clearing a field cannot be sent: null or empty is skipped except for angle, next step and met (`store.ts:408-411`), while GigRadar supports clearing (`people.ts:827`).
  - Question for planner: Do pending rows block refresh for those fields, what detects a stale write, and how is a clear expressed?

- **U2** — Draft wants erasable people but defines no forget across the stores.
  - Draft location: lines 19, 26, 57 ("Nothing is deleted from GigRadar")
  - Tension: the port has no delete. A caller may delete only a card it created that nobody else touched; otherwise 403 or 409 (`store.ts:599-629`). With two GigRadar callers, one touching the other's card blocks both. GigRadar's delete keeps the person's interactions (`people.ts:461-464`), Rolodex's removes them, and the outbox holds text and handles too.
  - Question for planner: Which program starts a forget, what does it erase in each store including the outbox and mirrored notes, and what prevents recreation?

- **U3** — Draft surfaces both "swept senders stay" and "people tied to an application cross".
  - Draft location: lines 41, 47, 48, 76
  - Tension: the sweep itself ties senders to applications (`src/lib/people/inbox.ts:79-88`), so one person meets both rules. With no origin on the row the rule cannot be evaluated.
  - Question for planner: Which rule wins, and what stored fact decides it?

- **U4** — Draft requires `check` before every draft and also requires working with Rolodex off.
  - Draft location: lines 13, 51, 63, 84
  - Tension: no answer is defined for unreachable, stale, or unmatched. GigRadar also has its own scam block built from local facts and incidents (`incident-log.ts:40-56,121`), which `checkProspects` never sees; it could answer `cold-ok` for a person GigRadar blocks. LinkedIn-only prospects are rejected or unmatched: the schema needs email, phone or org, and matching ignores `linkedinUrl` (PR 72 `src/sync/gigradar.ts:22-36,78-85`).
  - Question for planner: Does no answer block or warn, does the stricter of the two sources win, and is LinkedIn matching in scope?

- **U5** — Draft gives "who introduced whom" to Rolodex and the networking record to GigRadar.
  - Draft location: lines 7 and 49
  - Tension: GigRadar's intros are networking records. Rolodex already has an intro entity and a GigRadar intro grant with a documented mapping (`docs/RUNBOOK.md:70-77`), which the draft does not mention.
  - Question for planner: Who owns an intro, and does the existing intro path join the outbox?

- **U6** — Draft orders "writes" before "move-in".
  - Draft location: lines 57 and 90
  - Tension: once writes are on, each unlinked person is created or auto-matched before the owner has reviewed the match report, which defeats the report.
  - Question for planner: Are writes limited to linked cards until move-in is complete?

- **U7** — Draft refreshes organisation from Rolodex but gives companies no owner.
  - Draft location: lines 37 and 45-49
  - Tension: GigRadar companies carry kind, domain, application links and rollups keyed by its own normalised name; Rolodex has its own organisations with different matching. A refreshed spelling can create a new company row, and the person moves to it. Rollups count applications through that link (`people.ts` `companyRollup`), so counts change.
  - Question for planner: Is organisation a display string on the linked card, or does company identity cross too?

## Convention violations

- **C1** — The brief hard-wires private services into core.
  - Draft location: line 55 ("in GigRadar asks Rolodex ... and Mnemosyne ... Drafts and Cardea read that brief"), against line 35 ("Core never says Rolodex")
  - Convention: `CLAUDE.md` core/user boundary
  - Question for planner: Is the brief built only from the contacts and memory ports, and how would Cardea read it when GigRadar is off (line 13)?

## Posture mismatches

- **P1** — Several parts are larger than the need shown.
  - Draft location: lines 41, 51, 55, 71
  - Posture reference: composable substrate; smallest working change
  - Candidates to drop or defer: the second caller and its queue path, because line 47 keeps sweep-only people home and little is left for it to send; `buildBrief`, because `loadRelationshipHistory()` already assembles cited people and application history for prep; the Mnemosyne layers, which nothing in the people split depends on.
  - Question for planner: Which of these does the first useful release need?

- **P2** — A two-way field sync is chosen without comparing a one-way option.
  - Draft location: lines 28 and 37 ("small change")
  - Posture reference: option table, section 3
  - Why: H1, H7, H13 and U1 are mostly costs of the refresh. The table has no option where GigRadar keeps its fields, stores a link, asks `check` and `get` live when online, and sends owner-made interactions out.
  - Question for planner: Why is a refreshed copy needed rather than a link plus a live read with the local card as fallback?

## Notes

- Confirmed as stated: Cardea sends people to Rolodex and only a meeting opportunity to GigRadar; the GigRadar caller can read and write intros only; the bind is fixed at all interfaces; the layered plug-in refuses people, answers and content; PR 72 is not exposed through serve.
- `checkProspects` lives on a branch cut before review, organisations, intros and handles; its own intro and agreement tables overlap the later intro entity. "Rebased" (line 70) understates that work.
- The draft's funding dependency (line 17) is not in this branch's base; it is only in uncommitted work in another checkout.

## Out of scope (this pass)

Grill does NOT propose solutions, score quality, gate work, or prioritize findings. Each finding ends with a question for the planner; the planner's job is to revise the draft (or document accepted deviations) before stories are written.
