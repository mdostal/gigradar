# Design discussion: people-and-memory-split (revision 1, after the grill)

Facts are in `research-brief.md`. Findings (V, H, U, C, P) are in `grill-record.md`; each change below names the one it answers.

## 1. What are we doing?

Three programs, one job each, one owner of each truth.

- **Rolodex owns people.** Who someone is, how to reach them, how the owner knows them, notes, conversations, introductions, and whether to contact them.
- **Mnemosyne owns what the owner's digital twin knows.** Confirmed facts, stories, voice, preferences, decisions, lessons.
- **GigRadar owns the work.** Listings, applications, answers, stages, mail evidence, funding, caps and pacing, in its own database.

GigRadar reaches Rolodex through a plug-in. It never copies its records into Mnemosyne.

Done looks like this:
- A person known to Rolodex, GigRadar and Cardea is **shown once**, with one history, whichever program asks.
- GigRadar checks "may I contact them?" before every outreach draft.
- Each program still runs with the other two off, and says what it could not read.
- Nothing in Mnemosyne contains contact details or a list of people.

## 2. What I found

- Half the boundary exists. Cardea writes people to Rolodex only. `rolodex serve` knows a `gigradar` caller. GigRadar's layered memory plug-in already refuses people, answers and content (`docs/PANT-2984.md`).
- The middle is missing. GigRadar has no Rolodex client. Rolodex refuses GigRadar's writes except intros. The trust and prospect check sits in an unmerged PR.
- Rolodex's contract has no field for warmth, how known, shared context or degree (H1).
- Cards live in separate books: Cardea writes `client:<install>`, the desktop app `user:local`, and a card never changes book (H2).
- An immediate Rolodex write that matches on an email or phone replaces that card's name and lists (H3).
- GigRadar's store functions are synchronous and run in transactions; `searchPeople()` and `loadRelationshipHistory()` are already async (H12).
- Mnemosyne has a people store of its own, for one purpose: what a caller said to one Cardea install, kept on that machine and erasable.

## 3. Options and cost-benefit

| Option | Benefit | Cost and risk | Verdict |
| --- | --- | --- | --- |
| **A. Leave it.** | No work. | Two books that drift; warm in one, unknown in the other. | No |
| **B. Copy GigRadar into Mnemosyne.** | One search box, already coded. | Append-only, so old facts return. No exact lookup, so "may I contact them?" is a guess. People can land in a hosted vector store and cannot be cleanly forgotten. Listings drown the twin's facts. | Ruled out by the owner |
| **C. Rolodex replaces GigRadar's people tables.** | One table. | GigRadar cannot run alone. Seven foreign keys and nine callers change at once. | No |
| **D1. Rolodex owns; GigRadar keeps a refreshed copy.** | Offline reads. | Two-way refresh, field conflicts, no change feed, silent overwrites (U1, H13). | First draft, dropped |
| **D2. Rolodex owns; GigRadar keeps a link and reads live.** | One truth, no refresh, no field conflicts, small change, runs alone. | A local call per person view. Offline shows only GigRadar's own evidence. | **Recommended** |
| **E. One shared database.** | Free joins. | One schema for three programs; anyone reads everything. | No |

D2 beats D1 because every hard finding in the grill (U1, H1 blanking, H13) comes from keeping a second editable copy (P2).

## 4. Approach

**A. A contacts port in core.** `src/lib/contacts/`, shaped like `src/lib/memory/backend.ts`: `registerContactsBackend()`, `Config.contacts = { backend, plugin?, settings? }`, built-in `local`. Methods: `find`, `get`, `save`, `log`, `check`, `forget`, `status`. Core never names Rolodex.

**B. A link, not a copy.** New table `contact_links(person_id, backend, contact_id, linked_at)`. GigRadar's `people` row stays as evidence of who wrote about which application. It is never overwritten from Rolodex.

**C. Reads are live and labelled.** Person view, search and history ask the plug-in, then show GigRadar's own evidence beside it. Cards joined by `same_as` across the books the caller may read are shown as one person (H2). Off or slow means the local part plus "Rolodex could not be read".

**D. Only deliberate writes cross.** What the owner or an agent states through `remember_person`, relationship context, call notes and debriefs. The hook is in those async entry points, not in the synchronous store (H12). Sweeps never write to Rolodex, so there is one caller, not two (P1, H5).

**E. Safe writes in Rolodex.**
- `create` refuses with the candidates when a handle already belongs to a card; it never replaces (H3).
- `update` names the card id and the version it read; a newer card answers 409 (U1). It can clear a field, and it adds to lists instead of replacing them.
- The same source reference with new text is a correction, not ignored (H7). A deleted card's references are remembered, so a retry cannot bring it back.
- A caller may ask to be reviewed (`propose: true`) and never the reverse. An agent's own inference is always proposed. The owner's statement is accepted. GigRadar runs on the owner's machine as the owner, so the server trusts its credential, and we say so (H6).
- A caller can read the outcome of its own proposals (H4).

**F. Outbox for additions only.** Notes, calls and new people queue when Rolodex is off. An edit to an existing card is refused with a plain message instead of queued, so a late send cannot undo a newer edit (U1).

**G. Ask before contact.** `check()` returns the strictest answer of Rolodex's tier and flags and GigRadar's own scam and hold records (V1, U4). Results: `blocked`, `hold`, `warm`, `cold`, `unknown`. Rolodex off is `unknown`, and `unknown` is treated as hold, never as cold.

**H. Forget has one path (U2, H9).** GigRadar deletes its rows and asks Rolodex to delete. If someone else touched that card, Rolodex queues a forget request for the owner. Mnemosyne holds no people records to forget; a check searches it for the name and lists anything found.

**I. The twin, separately.** Uses the layered plug-in only. The bulk path for people and content is removed, including the copy made on every save (H9). Layers: profile facts, stories, voice, decisions, preferences, lessons. A note enters when the owner confirmed it, with its recording or document named. It may name a person by Rolodex id. It does not block the people work (P1).

**J. One history for drafts and Cardea.** `loadRelationshipHistory()` is extended, not replaced: people from Rolodex, the application from GigRadar, matching stories from Mnemosyne, each labelled. This is what #671 needs.

**K. Smaller rules the grill asked for.**
- Text Rolodex marks `untrusted` stays marked in GigRadar's views and prompts (H14).
- Facts and notes cross as interactions with channel `fact` or `note`; messages keep their real channel. Last contact is worked out from them, not stored (H11).
- Someone seen only in swept mail but tied to an application is offered in the match report. They cross when the owner ticks them or someone writes about them on purpose (U3).
- Introductions belong to Rolodex. GigRadar's networking row is the to-do and holds the intro's id (U5).
- Companies stay in GigRadar, because its rollups count applications. Rolodex has its own organisation record, matched by name when shown (U7).
- Writes stay switched off until the match report is decided, so a new card is never made for someone already there (U6).
- The joined history asks "a contacts backend" and "a memory backend". No private name appears in core (C1).

**Words (V1, V2).** *Person* is a GigRadar evidence row. *Card* is a Rolodex record. *Caller record* is Mnemosyne's per-install record for Cardea. *Warmth* is how close the owner feels; *trust tier* is what a caller may be given; both live on the card.

## 5. What could go wrong

- **Two people merged (high).** Create never matches silently; the owner decides unsure pairs.
- **A blocked person contacted (high).** Strictest answer wins; unknown holds.
- **Contact details leak (high).** Handles travel only on the signed local channel. A property test covers Mnemosyne and prompts.
- **Rolodex off while drafting (medium).** The draft is marked incomplete, not ready.
- **An old Mnemosyne build left running (high).** Current code refuses a wide bind with no token, an older build does not (H8). Run the current build as a managed service, bound locally.
- **Contract drift with the host (medium).** 1.6 is additive; the host re-copies when ready. Direct `rolodex serve` does not wait for it.

## 6. Dependencies

Rolodex PR 72 rebased. `rolodex serve` gets a bind address and a GigRadar write grant. One Rolodex database per install, under the owner's state folder, used by both the service and the desktop app.

## 7. Decisions, with the default used if the owner says nothing

1. Senders seen only in swept mail do not become cards. *Default: they stay in GigRadar.*
2. What the owner states goes straight in; what an agent infers waits for review. *Default: yes.*
3. People a receptionist screens stay in that receptionist's book until accepted into the owner's. *Default: yes, shown as one person.*
4. Mnemosyne's per-install caller records stay for Cardea only. *Default: yes.*

## 8. Verification

- Contacts port contract suite against `local`, a fake, and a real `rolodex serve` on an in-memory database.
- Rolodex off, slow, wrong token, 409: no lost addition, no silent overwrite, one issue raised.
- Property test: no email, phone or profile link in anything sent to Mnemosyne.
- Live: one real person entered in all three programs is shown once with one history; then each program is stopped in turn.
- Not verified: load. One owner, hundreds of cards.

## 9. Scale

**Large**: three repos, a contract change, a data move. No outline beyond `delivery-plan.md`: the slices are small and each leaves every program working.
