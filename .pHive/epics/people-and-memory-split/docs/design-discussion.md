# Design discussion: people-and-memory-split (revision 3)

Revision 1 treated Mnemosyne as one shared memory and put too many people in Rolodex. The owner corrected both on 2026-12-26. Revision 2 was reviewed against the code (27 findings, `grill-record-2.md`); this revision answers them, one by one in `grill-answers-2.md`. Facts are in `research-brief-2.md`.

## 1. The shape

Five jobs. Each owns its own record.

| Part | Its job | Its record |
| --- | --- | --- |
| **GigRadar** | Find work, apply, run the outreach list, keep every stage | `gigs.db` |
| **The twin** | What the owner has done and knows, with proof | its own folder and database |
| **Rolodex** | The people the owner really knows | `rolodex.db` |
| **Cardea** | Talk: calls, inboxes, sending, booking | one database per receptionist |
| **Suada** | Learn: gaps, practice, tests, moving a skill up | one database per learner |

**Mnemosyne is not a sixth box.** It is a kit. A program that needs memory runs its own instance, with its own levels and its own rules. The large shared instance that holds engineering knowledge is not part of this.

```mermaid
flowchart LR
  subgraph G[GigRadar]
    GD[(gigs.db)] --> GM[own Mnemosyne instance<br/>4 levels]
  end
  subgraph T[The twin]
    TD[(files + twin.db)] --> TM[own Mnemosyne instance<br/>4 levels]
  end
  subgraph R[Rolodex]
    RD[(rolodex.db)] --> RM[own instance, later]
  end
  C[Cardea<br/>calls, inboxes, sending]
  S[Suada<br/>practice, tests, chart]
  G -- job needs X --> T
  T -- lines with proof --> G
  G -- approved outreach list --> C
  C -- replies, bookings, opt-outs --> G
  G -- person who qualifies --> R
  R -- one-pager, may I contact? --> G
  G -- what jobs ask for --> S
  S -- tested result, approved --> T
  T -- what is already known --> S
  C -- recordings --> T
```

**One rule holds it together: an index says where, the record says what.** Levels 1 to 3 of any instance hold short entries with a link. Level 4 is the record. Anything written, sent or decided is read from the record.

## 2. The four levels

The same four in every instance. What fills them differs.

| Level | Question it answers | Kind of store | Rule |
| --- | --- | --- | --- |
| **1. Quick** | "Do we have this name, company or skill?" | Words, exact and near-exact | No model call. Tried first |
| **2. Subject index** | "What is like this?" | Meaning plus words | Short summary and a link, never the full text |
| **3. Links** | "What is connected to this?" | From, relation, to. Mnemosyne's existing links store (spaces) | Ids only. No email, phone or message text |
| **4. Record** | "What exactly is it?" | The program's own database and files | Opened by link, read-only for everyone but its owner |

**How a lookup runs.** Quick first. One exact match: open the record and stop. Otherwise the subject index, then the links of what was found, then open the records. A result under the minimum score is "nothing found", not the nearest thing. Every hit carries its level, its link, the date it was indexed, and **who wrote the words**: the owner, one of our programs, or an outsider. A job post or a stranger's mail is always marked outsider, and is shown as data, never followed as an instruction.

**Meaning search stays on the machine.** The default is the local Ollama model. The twin's and GigRadar's instances refuse a hosted one. With none running, levels 1 and 3 and word search still work, and the answer says so.

**Name.** Mnemosyne already uses "level" for its own store types and for privacy. In its files these four are called `layers`, as in its drop-in package; "level" is the word we use with people.

**Two questions never use an index.** "May I contact this person?" and "did we already apply?" go straight to the record, because an index can be behind.

**Links.** One form everywhere: `program:kind/id`, with an optional place in it.

- `gigradar:application/…`, `gigradar:gig/…`, `rolodex:card/…`
- `twin:skill/…`, `twin:evidence/…`
- `recording:circleback/ID#t=00:14:32`, `mail:ID`, `repo:name@commit#path`, `suada:result/…`

The program named in the link opens it. If the caller may not see it, the answer is "exists, not open to you".

### What each instance holds

| Level | GigRadar's instance | The twin's instance | Rolodex's instance (later) |
| --- | --- | --- | --- |
| 1 Quick | Job titles, companies, skill names, stages | Skill, project, client and story names | Names, companies |
| 2 Subject | Jobs, what they ask for, applications, our past answers, job mail and calls, what worked | Stories, facts, what was said in recordings, decisions, voice | One-pagers |
| 3 Links | Person or company to job, application, outreach | Skill to project to client to proof | Who knows, introduced or refers whom |
| 4 Record | `gigs.db`, plus pitch and lesson notes | Twin files, `twin.db`, source register | `rolodex.db` |

GigRadar's level 3 is the "link to all the people": it holds a person's link and what they are connected to. The person's details stay in Rolodex or in GigRadar's outreach list.

Cardea keeps the memory it has: one file per receptionist, callers kept apart. It asks the others through their tools. Suada keeps its database and reads the twin. Either can get an instance later by adding a manifest; nothing here waits for it.

### Who may read what

**Only a program holds the key to its own instance.** Nobody searches another program's memory directly. They ask that program, which decides. So GigRadar's scam notes and calendar rules stay where they are now, behind their own small tools, and are not mixed into the four levels.

Each asker gets its own door: a named list of tools fixed in the settings that start it, never picked by a model (`gigradar mcp --door cardea-public`, `--door cardea-owner`, `--door suada`). A tool not on the list does not exist for that asker. This stops a talked-round assistant and honest mistakes. It does not stop a hostile program running as the owner on the owner's machine; nothing here claims to.

| Reader | GigRadar | Twin | Rolodex | Suada |
| --- | --- | --- | --- | --- |
| The owner's own agents | all | all | all | all |
| GigRadar | its own | facts, proof, voice | cards it is linked to, contact answer | results |
| Cardea, talking to an outsider | nothing | only what is marked **public** | nothing | nothing |
| Cardea, talking to the owner | asked item | all | all | sessions |
| Suada | what jobs ask for, never people | skills and proof, names removed | nothing | its own |

With an outsider on the line, Cardea has its own memory of that caller, as today. The card and the application are shown to the owner beside the conversation, and used when a reply is drafted for the owner to approve.

Folders the owner keeps apart, such as family or medical notes, are on a refuse list that every feeder checks before reading.

## 3. What must change in Mnemosyne

Separate instances work today. Its spaces already have links, delete, forget and keys. The plain notes do not, and that is what levels 1 and 2 use:

1. **Save by link, replace, delete** for notes, many in one call. Saving the same link again replaces the old entry. Deleting a link removes it from every level.
2. **One layer file per instance.** It names each level, its store, who writes, and its link kinds. Layers are created at start. It replaces the two GigRadar files that disagree. Names use letters, digits, `-` and `_`.
3. **A lookup plan.** The order in section 2, a minimum score that also covers word hits, the real link in every hit, and who wrote it.
4. **Links for more than people.** The spaces links store takes jobs, applications, skills, projects and evidence too.
5. **Safe rebuild.** Reindex refuses to run without a folder inside the home. A rebuild fills a new copy, compares its count with the record, then swaps.
6. **Install as a service**, with tokens set and a local address only.

A fifth level later, or another store for one level, is a change to that file, not to a program.

## 4. The twin

> **Changed by the owner on 2026-12-26: the twin is its own product in its own repo, `mdostal/sosia` (working name, private for now).** Its architecture and stories there replace tw-01 to tw-08 and win where this section differs. It starts as a checked copy of the twin tables, GigRadar then asks it, the resume builder moves, and the switch comes last. The door is `find`, `open`, `prove`, `status`, later `suggest`.

The twin is its own product: own repo, own folder, own database, own instance. It answers with GigRadar closed. The door is four tools: `twin.find`, `twin.open`, `twin.prove`, `twin.suggest`. Suggest never makes anything true; only the owner's yes does.

**What moves out of `gigs.db`:** the career graph, its evidence, skill versions and open questions; recordings and their review list; the career interviews; stories; the register of sources. They move together because they are written together.

**What stays:** jobs, applications, answers sent to employers, tailored resumes, job interviews and their scores, people and outreach. These keep a twin link where they had a row number.

**How it moves, without a second copy growing in the old place:**

1. First the line, no move. Every twin table is reached through one handle, `twinDb()`, still pointing at `gigs.db`. A test fails on any query that touches both sides or any twin call given the job database. The four places that write both are split.
2. Then the file. Copy, compare every count and link, switch, and keep the old tables read-only for two weeks. The career module refuses to create its tables in a database not marked as a twin.

### How it is stored

```
twin/
  files/        facts, stories, voice, positions and rules, in plain text the owner can read and edit
  twin.db       skills, projects, clients, roles, results, links between them, proof, decisions
  sources/      a register of every recording, document, repo and mail used: link, date, fingerprint
  mnemosyne/    the instance: levels 1 to 3, can be thrown away and rebuilt
```

**Files or database?** Words the owner would edit live in files. Things that are counted, joined or dated live in the database. Each item has one home; the other holds its link.

### The skill map

Each skill carries five separate answers. They are never mixed into one number.

| Answer | Values | Who sets it |
| --- | --- | --- |
| **Level** | entry, intermediate, advanced, expert | The owner, or a Suada test the owner accepts |
| **Proof** | 0 mentioned, 1 on a profile or resume, 2 the owner said it, 3 there is a thing to show (code, site, document), 4 someone else or a result confirms it | Worked out from the evidence |
| **Fresh** | last used, and how likely it has faded | Worked out from dates |
| **Tested** | Suada's result and date, or never | Suada |
| **Known to be true** | guessed, suggested, confirmed by the owner | The owner |

The code has other level names today (exposure, working, proficient, architect, plus rusty). They map to entry, intermediate, advanced and expert. Rusty hides what the level was, so those skills become "level not set, not fresh" and are asked about.

**One owner for each answer.** The twin holds the level. Suada holds the tests and says when to refresh. The chart reads both and stores nothing.

### History

A project, role or client has dates, what was built, the skills used and the result. A corrected fact is closed with a date and the new one points to it, so "what did we say in October?" has an answer. Today a changed level or summary is overwritten; a change log is added for those.

### Proof and callbacks

A piece of evidence is a link, the exact words, a date, who said it, and **who may see it**: private, may be described, or public. Private is the default. Recordings, mail and tests become allowed kinds; today they are not. A client also has "may we name them?", which starts as no unless they are already named on a public profile.

Two different acts, kept apart:

- **Index a recording.** Automatic, for work recordings the owner took part in. **Only the owner's own words go into the index**, each with its minute. What others said is read by opening the recording. It claims nothing about the owner. A recording that looks private, or that we cannot place, waits and is asked about in a batch.
- **Claim something about the owner.** Needs the owner's yes, once, for each claim.

Today both wait in one long review list, so recordings help nobody. Splitting them makes recordings useful at once.

**Forgetting.** One command takes a link: a person, a recording, one passage. Every program removes its entries and answers with a count, and the result says what is left, such as a backup and the day it expires. The link is remembered so a later import does not bring it back.

The review becomes a talk, not a list. Similar items are grouped, repeats dropped, and people go to the outreach list instead of the twin. The owner is asked in batches: "these eight skills, which are advanced?"

### How an answer is judged

1. **Unknown is never "no".** The answer is "let me check with the team".
2. A sentence to an outsider needs a claim the owner confirmed. A number needs proof 2 or higher, and its link.
3. Two sources disagree: show both, use neither, ask once.
4. Related experience is offered as related, with the reason, never as direct.
5. The twin is checked against questions the owner has already answered, held back from it. Scored on: right, link opens and says it, sounds like the owner, says "let me check" when it does not know. A change that lowers the score is not released.

### From a job to a resume with proof

1. GigRadar splits the job into requirements.
2. For each, the twin answers: **proven**, **related**, or **not known**, with links.
3. GigRadar picks lines from **approved bullets**, wording the owner has agreed to. Each line keeps its links. Today a line can be copied word for word from any evidence; that is closed. Private evidence backs a line and is never quoted in it.
4. Three things come out:
   - **The resume.** Links in it only go to public things: a site, a repo, a case study, a talk.
   - **The evidence sheet, for the owner.** Every line, and every link behind it, including the minute in a recording. It is also the prep sheet for the interview.
   - **The evidence sheet for the employer, when the owner wants one.** A file to attach, not a web page, so nothing stays online. Built only from pieces marked public or may be described. A client name shows only if that client may be named.
5. "Not known" goes to Suada as demand and to the next talk with the owner.

## 5. People: outreach list first, Rolodex later

**Outreach is a list in GigRadar.** Everyone we might write to or have written to is there and nowhere else. It joins today's four places (networking, suggestions, warm leads, batches) in one view with one set of steps:

`found → approved → sent → replied → talking → qualified` or `closed`, `opted out`, `blocked`

**Rolodex has a door.** A person enters when all three are true:

1. They are fine with being contacted.
2. At least one reason: a client, someone the owner works with, someone who offered to make connections, or a real conversation or interview.
3. There is a one-pager. We draft it from the conversation, so it is never homework. A client or colleague needs no interview.

The rule lives **in Rolodex**. Cards get a state: **candidate** or **in the book**. Every way in makes a candidate: Google sync, the import, GigRadar, Cardea, an agent. Only `admit` moves someone into the book, and it checks all three. The owner can admit by hand and give the reason. Candidates are out of sight by default and are never used for introductions or suggestions. So the next Google sync cannot fill the book.

GigRadar and Cardea only offer people who already meet points 1 and 2, with the link that shows it.

Four things in Rolodex are fixed with it, or none of this works: a caller can both offer and ask; the caller learns what became of its offer and gets the card's link; one person met by two programs is shown as one; and a match never overwrites another person's card.

**The one-pager:** who they are and what they do; how we know them; what they are good for; who they want to meet; what they offered and what we offered; referral terms; what not to pass on; last talk and next step; links. It has versions and each statement has its link.

**Links in Rolodex are about relations** (knows, introduced, works at, refers for). **Links in GigRadar are about work** (wrote about this job, sits on this interview). They are not the same map and are not merged. A GigRadar row keeps the card's link once someone is let in.

**May I contact them?** One check before any draft. It asks GigRadar's do-not-contact list and blocks, then Rolodex, and takes the strictest.

| Answer, strictest first | When | What a draft does |
| --- | --- | --- |
| **Blocked** | Opted out, scam, or the owner said no | No draft |
| **Hold** | A company hold, or a source could not be read | Draft kept, marked "not checked" |
| **New** | Nobody knows them | Cold rules apply |
| **Known** | In the book | Warm rules apply, with the card |

GigRadar has no do-not-contact list today; it gets one. It covers people who will never be in Rolodex. An opt-out is passed to every Cardea assistant and marked on the card. Only the owner lifts it.

**The cards already there** are not removed. The ones that do not meet the rule become candidates, and we draft the missing one-pagers for the rest.

## 6. Cardea: all the talking

- **Out.** GigRadar sends approved messages in the shape Cardea already accepts. Cardea has one wording for a whole list, so a message written for one person goes as a list of one. Cardea skips people who opted out and anyone in a live conversation. On LinkedIn it prepares and the owner sends. This plan changes no send rule.
- **One yes.** Today one message would need three approvals: in GigRadar, for the list, for the text. The aim is one, on the page that shows the exact words, carried through with its fingerprint. If a word changes, it is asked again. This needs a change in Cardea and waits until the owner has lifted the send block.
- **Back.** GigRadar reads Cardea's outcomes from where it last stopped, and each moves a step. Booked and opted out are typed in by a person today; Cardea learns to report them by itself.
- **Before a reply is drafted**, one history: the thread, the application, the card, matching stories. It is for the owner and the draft, not for a live talk with an outsider.
- **After a call** the recording link goes to the twin's register, the outcome to GigRadar, and a person who qualifies is offered to Rolodex with the reason.
- **Inboxes last, one at a time.** Only one program **acts** on a mailbox (files, replies). The other may read. Cardea cannot take one over until it passes on every message with its thread link, because GigRadar gets rejections, interview invites, test requests and receipts from that mail. GigRadar still decides what a job mail means. For a week both read and the results are compared; then the switch moves.

Two joints are broken today and get fixed first: the shape GigRadar sends, and the rating tool Cardea asks GigRadar for, which does not exist.

## 7. Suada: growing the chart

The twin says what the owner has done. Suada says what the owner can do now, and moves it up. The **skill chart** shows both side by side, for every skill.

1. **Pick.** Suada suggests a skill and says why: jobs ask for it and we lack it, it is fading, a project or a piece of content needs it, or the owner wants it.
2. **Aim.** From a level to the next one. Each level has a short list of things you can do at that level.
3. **Practise.** A set of small exercises, in order, with time and parts.
4. **Show.** Answers for knowledge. For work by hand: photos or video, checked against the list.
5. **Test.** Pass, or repeat the part that failed.
6. **Use it.** In a real project or a post.
7. **Record.** The owner accepts, and the twin gets the new level with the test, the pictures and the project as proof. Later it fades and Suada brings it back for a short refresh.

Suada can hold a lesson, a test and a review date today. New: a level attempt that can happen many times for one skill (today a second result for the same skill is dropped), photo and video as an answer, the list of things to meet per level, and a result message that names level, test and proof. The twin takes it as a suggestion that carries the owner's yes, instead of the general tool that marks anything as confirmed.

**Worked example, soldering: entry to intermediate.**

| Set | Exercise | Shown by |
| --- | --- | --- |
| 1 | Tin wires and the tip; 20 through-hole joints on scrap board | Close photo, both sides |
| 2 | A small kit that must work | Photo and it running |
| 3 | Take parts off and clean the holes without lifting pads | Before and after |
| 4 | Surface parts, large to small, then one chip with many legs | Close photo, no bridges |
| 5 | Find and repair three faults on a bad board | Short video saying what was wrong |

Intermediate means sets 1 to 4 pass twice, a week apart, and set 5 once. It ends in a real print-and-electronics project, which is also a post.

The same frame fits any skill: a level list, five sets, a way to show it. A picture check by a model is a suggestion with reasons. The owner, or a person who knows the craft, decides.

## 8. What passes between them

Every message has an id, a type, a time, a link and a sender. Receivers keep their place and ignore repeats. Each program offers a list of changes since a point; there is no message broker.

| When | From → to | Carries | Who says yes |
| --- | --- | --- | --- |
| A job is scored or drafted | GigRadar → twin | Requirements | none |
| | twin → GigRadar | Proven, related, not known, with links | none |
| Someone opts out | GigRadar → Cardea, Rolodex | Who, when, link | none to stop; the owner to lift |
| Forget | any → all | The link | the owner |
| An outreach list is ready | GigRadar → Cardea | People, channel, approved words | the owner |
| Something happened | Cardea → GigRadar | Sent, replied, booked, opted out, scam; later every message of a handed-over inbox | none |
| A person qualifies | GigRadar or Cardea → Rolodex | Person, reason, link, draft one-pager | the owner, unless the owner said it themself |
| Before any draft | GigRadar → Rolodex | Card link | none |
| A call ended | Cardea → twin | Recording link | none to index; the owner to claim |
| Jobs keep asking for X | GigRadar → Suada | Skill, how often, no names | none |
| A level is passed | Suada → twin | Skill, level, test, proof, the yes | the owner, once |
| A record changed | program → its own instance | Link and new summary, or delete | none |

For database records the last row is written with the change itself and sent after, so an instance that was off catches up. Files the owner edits by hand are found by their fingerprint on the next pass. A message can arrive twice; the second does nothing.

## 9. When something is off

| Off | What still works | What is said |
| --- | --- | --- |
| A Mnemosyne instance | Everything, on the database's own search | "Quick search only" |
| GigRadar | The twin, Rolodex, Cardea and Suada; job outcomes wait and are read later | "Applications not available" |
| The twin | Finding and tracking jobs | "No proof available"; drafts are not marked ready |
| Rolodex | GigRadar's list and history | Contact check answers "hold" |
| Cardea | Everything but sending | Lists wait |
| Suada | Everything | The chart shows the last result and its date |

Backups cover level 4 only. Levels 1 to 3 are rebuilt.

## 10. Cost and benefit

**Memory**

| Option | Gain | Cost | Verdict |
| --- | --- | --- | --- |
| One shared instance for all | One to run | One wrong rule shows everything to everyone; jobs drown the owner's facts; tied to a hosted store | No |
| One instance, many levels, all programs | One to run | One token opens all; one bad rebuild hits all | No |
| **One instance per program that needs it** | Own rules, own store, can be thrown away, matches how Mnemosyne was built | About 75 to 130 MB each; faults in section 3 must be fixed | **Yes** |
| No Mnemosyne, each database's own word search | Nothing to add | No search by meaning, each program builds its own lookup, no shared link form | Kept as the fallback |

**Where the twin lives**

| Option | Gain | Cost | Verdict |
| --- | --- | --- | --- |
| Stay in `gigs.db` | No move | Tied to the job tool; everyone reads the job database | No |
| **Own folder, database and instance, served by GigRadar** | Clear owner, own backup, own access | A real move: about ten tables, four places that write both sides, one safe switch | **Yes** |
| A sixth program | Cleanest on paper | Another app to build and run | Not now |
| Inside Suada | One chart | Mixes what was done with what was tested | No |

**Who enters Rolodex**

| Option | Gain | Cost | Verdict |
| --- | --- | --- | --- |
| Everyone contacted | Nothing missed | The book becomes a mail list and trust means nothing | No |
| Only by hand | Clean | Chore; good people forgotten | No |
| **A door with three checks, one-pager drafted for you** | Clean and no homework | A rule to build in Rolodex | **Yes** |

## 11. What could go wrong

- **Private words reach an employer (high).** Private is the default. Lines come from approved bullets, and the employer sheet from an allow list, never by removing things. A test plants private lines and looks for them in every outgoing file.
- **An old entry answers (high).** Save replaces. Anything that is sent is read from the record.
- **A second skill record grows in the old place (high).** The line is drawn and tested before the file moves, and the module refuses a database that is not the twin.
- **One approval that writes a person and a fact (medium).** They become two: the fact in the twin, and a suggestion to GigRadar's list, keyed by the approval.
- **Job mail lost in a handover (high).** No handover until every message is passed on and a week matches.
- **Two programs act on one mailbox (high).** One switch per mailbox, checked at start.
- **A flood of review (high, today).** Index without asking; ask only about claims, grouped.
- **The Rolodex door bypassed (medium).** Every way in makes a candidate; only one step admits.
- **Other people's words in the index (high).** Only the owner's own words go in.
- **Too much to run (medium).** Two new instances, not five. Each starts only when its first use is ready.
- **Pictures misjudged (medium).** A model suggests, a person decides.

## 12. Decisions, with the default used if the owner says nothing

1. The twin gets its own folder and database, served by GigRadar. *Default: yes.*
2. The Rolodex door: fine with contact, a reason, and a one-pager we draft. Clients and colleagues need no interview. *Default: yes.*
3. Evidence is private until marked. Employers see public links, and an evidence sheet only when wanted. *Default: yes.*
4. Cards already there that do not meet the rule become candidates, kept and out of sight. *Default: yes.*
5. Order: memory faults, the twin and resumes with proof, outreach and Rolodex, the skill chart, inboxes last. *Default: this order.*

## 13. How we know it works

- Mnemosyne: the trial in the brief becomes the test. Same link twice gives one hit, the new one. Delete gives none.
- Twin move: every count and link matches before and after, and a test proves no twin table is written in `gigs.db`.
- Resume: a real job gives a resume where every line opens its source, and the evidence sheet jumps to the right minute.
- Privacy: planted private lines never appear in an outgoing file or an outsider's call.
- People: one person goes from found to a card with a one-pager, and one without a reason is refused.
- Cardea: one approved test list goes out to the owner's own address and the outcomes move the steps.
- Suada: one soldering set is shown, judged, accepted, and appears as proof in the twin.
- Each program is stopped in turn and the table in section 9 is checked.

## 14. Scale

**Large.** Five repos and one data move. Slices and stories are in `delivery-plan.md` and `epic.yaml`. Each slice is useful alone.
