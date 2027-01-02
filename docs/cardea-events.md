# Cardea and GigRadar: the contract

GigRadar keeps jobs and the career record. Cardea, the assistant that owns mail, messages, calendars and calls, keeps those.
They share no database: Cardea posts events to GigRadar and asks it for context, over the two addresses below. Nothing here
sends a message; approvals stay where they are.

- Contract version: `1.1` (1.1 added `linkedin.accepted` and `linkedin.replied`). Send `contractVersion: "1"` or `"1.x"`. New optional fields and event types raise the minor version.
- Code: `src/lib/cardea/contract.ts`. Change it together with this file.
- One sample of every event type: [cardea-events.samples.json](cardea-events.samples.json). GigRadar's own tests send exactly these.
- A fake Cardea for tests: `src/lib/cardea/__tests__/fake-cardea.ts`.

## Set up

In GigRadar's config, with the token itself in the environment. Both addresses answer `503` until it is set.

```json
{ "cardea": { "inboundToken": "env:CARDEA_INBOUND_TOKEN", "mustNotSay": ["Travel plans."] } }
```

| Address | Body | Answer |
| --- | --- | --- |
| `POST /api/cardea/events` | one event | what happened to it (below) |
| `POST /api/cardea/context` | what the question is about | what to know before answering |

Send `Authorization: Bearer <token>` and JSON up to 1 MB. `401` wrong token, `400` not JSON, `413` too large,
`422` refused (for an event the body says why, and never quotes the message), `500` try again later.

Send events in the order they happened, one at a time. After no answer or a `500`, send the same event again.

## Every event

| Field | | |
| --- | --- | --- |
| `contractVersion`, `type` | required | |
| `eventId` | required | Cardea's own id. The same id twice changes nothing. |
| `occurredAt` | required | ISO time with offset. For a message, when it was received. |
| `account` | required | The mailbox, number or profile it came to. |
| `channel` | required | `email`, `linkedin`, `phone`, `sms`, ... |
| `sourceUrl` | wanted | Opens the message, booking or call. Kept with every change it causes. |
| `thread` | optional | `id`, and up to the last ten `messages` (`at`, `fromOperator`, `text`), the operator's sent replies included. |
| `about` | optional | What Cardea already knows: `gigKey` (from an earlier answer), `listingUrl`, `company`, `title`. |
| `person` | see below | The other side: at least one of `name`, `address`, `profileUrl`; `employer` when known. |

| `type` | Also carries |
| --- | --- |
| `message.received`, `message.sent` | `person` and `message` (below). `message.sent` is what the operator sent. |
| `booking.made`, `booking.moved`, `booking.cancelled` | `booking`: `id` (the same for all three), `calendarUid`, `title`, `startsAt`, `endsAt`, `timeZone` (IANA), `people` (`name`, `email`), `link`, `location`. A move carries the new times. |
| `call.completed` | `call`: `id`, `bookingId` or `calendarUid` when it was booked, `startedAt`, `endedAt`, `summary`, `purpose` (`interview`, `screen`, `other`), `nextStep` (`text`, `by`: `operator` or `them`, `dueAt`). |
| `sender.judged` | `person` and `judgement`: `verdict` (`vendor`, `spam`, `scam`), `reason`. |
| `linkedin.accepted`, `linkedin.replied` | `outreach` only (below). `channel` must be `linkedin`. No `person`, `thread`, `message` or `about`. |

### `message`

- `id` is required. If the channel gives none, make up a stable one and set `idMadeUp: true`. Account, channel and message id
  together stop doubles, even under a new `eventId`.
- `receivedAtUncertain: true` when the time is a guess. Such a message goes into the history and moves nothing.
- `text` is required: plain text, never HTML. `textFromHtml: true` when converted. Over 200 KB, cut it and set `textCut: true`.
- `links`: `label` and `url` for each. `attachments`: `name`, `type`, `size` only.
- `listMail`: `true`, `false` or `"unknown"`. Say `"unknown"`, never `false`, when not sure.
- `subject`, `to`, `cc`, `calendar` (the text of an invite file) may be left out.
- **Never hand over a message with a sign-in code.** If one slips through it is refused and nothing of it is kept.

GigRadar reads the text to decide what it is about, then drops it. It keeps the subject, who wrote, when, and the link.

## The answer to an event

```json
{
  "contractVersion": "1.1",
  "eventId": "evt-1",
  "receipt": "taken",
  "match": { "status": "matched", "gigKey": "exampleboard:platform-lead" },
  "threadIsTheirs": "yes",
  "changes": ["history", "waiting for your reply", "stage: interview", "interview round added"],
  "application": { "gigKey": "exampleboard:platform-lead", "stage": "interview" }
}
```

(`application` is shortened here: it is the whole context described below.)

- `receipt`: `taken`, `already-had` (nothing changed), or `refused` with a `reason`.
- `match.status`: `matched`; `could-be`, with `candidates` and the reason for each; or `none`.
- `threadIsTheirs`: `yes`, `no` or `not-sure`: does this thread belong to the job search? On `not-sure` it stays with the
  assistant and the operator. Which side owns a thread is kept in Cardea.

**Uncertain matches.** GigRadar asks the owner once per conversation, on its Issues page or through an agent (`questionId`).
Later events in that conversation wait on the same question. The answer applies to all of them in order; "none of these" is
remembered. An event that names the job (`about.gigKey`) settles the question too. What a sender says about their own employer
never decides alone. Nor does a listing's link when the message would move the application (a rejection, an invitation) and the
sender is not known to speak for the company; the same goes for later messages in a conversation known only by such a link. A company's automatic mail that says nothing about an application matches the
company, not a job.

**What events change.** Stage, interview rounds, contact history, whose turn it is, and the next step agreed on a call. Stages
never move back, and an old event never undoes a newer one. A booking event that arrives after a newer one for the same
booking changes nothing, and so does an older invite in a message. A call is written up on the interview its `bookingId` or `calendarUid`
names; with neither, on one that began within 30 minutes of it. A call with `purpose: "other"` that names no booking only goes
into the history. A call held on a cancelled booking puts that interview back on. A scam verdict raises an issue and an unverified report; it blocks nothing by itself.

## What came of a LinkedIn outreach

GigRadar picks the people and writes the drafts. Cardea sends a text the owner approved, once a LinkedIn sign-in works, and
tells GigRadar what came of it with two events:

- `linkedin.accepted`: a connection request was accepted.
- `linkedin.replied`: the person answered.

```json
{ "contractVersion": "1.1", "eventId": "evt-9", "type": "linkedin.replied", "occurredAt": "2026-07-08T14:00:00Z", "account": "owner-linkedin", "channel": "linkedin", "sourceUrl": "https://cardea.example/e/evt-9", "outreach": { "draftId": 1, "personId": 1 } }
```

- `outreach` names GigRadar's own ids, never Cardea's: `draftId` (the warm lead the draft belongs to) or `personId`, or both.
  At least one is required. Nothing else may be in it.
- **The answer's text is never in the event.** It stays in Cardea; `sourceUrl` links to it. An event carrying text, a thread
  or any other field is refused.
- **An id GigRadar does not know is refused, never guessed** (`receipt: "refused"`, HTTP 422, with a `reason` that names the
  field). So is a `draftId` and `personId` that name different people. Nothing of a refused event is kept; Cardea shows the
  refusal to its operator.
- **Each is sent once.** The same `eventId` twice changes nothing, and neither does a second event of the same type for the
  same draft under a new `eventId`: `already-had`.
- With only a `personId`, the event applies to that person's one sent LinkedIn draft. If several are out, it goes into the
  person's history and moves no draft; send `draftId` to move one.
- `linkedin.replied` marks a sent draft `replied`, which closes its follow-up. A draft the owner already closed keeps what they
  said. `linkedin.accepted` goes into the person's history.

## Context before answering

Name one of: `gigKey`; the `eventId` of an event sent before; `threadId` with its `account` and `channel`; or a `person`.
With a `person`, add `account` and `channel` too: without them, earlier conversations with that person are not found.

```json
{ "contractVersion": "1", "channel": "email", "account": "owner@mail.example", "threadId": "th-1" }
```

The answer has `match`, `threadIsTheirs`, `mustNotSay` and, when matched to a job, `application`:

- `gigKey`, `title`, `company`, `listingUrl`, `stage`, `submittedAt`, `rounds`, `history` (up to 30 entries, with source links;
  an entry that did not come from Cardea gives only its kind and date, because its words may be the owner's own)
- `nextStep.action`: `reply` (they wrote last), `wait` (our side wrote last), `prepare` (something is booked), `none`
- `agreedNext`: the next step from the last call
- `payRules`: the owner's pay rules as `id` and `label`, never a figure. An `id` with a digit in it
  is sent as `pay-rule-<n>`, its place in the list. `postedPay` is what the listing says in public.
- `mustNotSay`: standing rules plus the owner's own list. They hold when no job was found, too.

The owner's private notes, pay figures and other applications are never in it. Asking changes nothing and raises no question.

## Limits

- A job without an application gets history only. An event never creates an application.
- If GigRadar's own mail sweep reads the same mailbox, its history can show a message twice. Turn one of them off.
