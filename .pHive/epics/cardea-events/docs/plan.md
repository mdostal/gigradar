# Cardea events: plan and grill (PANT-4785)

GigRadar keeps jobs and the career record. Cardea keeps mail, messages, calendars and calls. Cardea posts events to
GigRadar; GigRadar answers what it did with each, and answers context questions. No shared database.

## Triage

One repository, one PR to `dev`. The Cardea side (PANT-4583, PANT-4584) is planned, not built, so this side is built
against the contract file, its sample events and a fake Cardea. Calendar and booking care stays with PANT-4585.

## Slices

1. Contract: `docs/cardea-events.md`, `src/lib/cardea/contract.ts`, sample events, fake Cardea.
2. Store: `cardea_events` (ledger) and `cardea_questions` (asked once), both followed by gig merges.
3. Match: matched, could be one of these (with reasons), or no match.
4. Apply: stage, interview round, history, agreed next step, with the link to the source.
5. Context: application, stage, history, pay rules by reference, what must not be said.
6. Surfaces: two bearer-token routes, MCP tools, a question panel on the Issues page.

## Grill

| Challenge | Decision |
| --- | --- |
| Cardea retries with a new event id | Messages are also unique on channel + account + message id. |
| Same id, other content | First one wins, nothing changes. |
| Events arrive out of order | A booking event older than the last one applied for that booking is recorded as stale. |
| Two applications at one company | One question per conversation. Later events in it wait on that question. The answer applies to all, in order. |
| "None of these" | Kept as the answer. The conversation is not asked about again. |
| No candidate at all | Recorded as no match. No question, or every newsletter would raise one. |
| A guess from the text of a mail | Only an application the event names, its listing link, or an earlier answer in that conversation matches alone; other clues match only when exactly one application fits. |
| An old mail undoes the owner's stage | Stages only move forward, never out of a closed stage, never past a newer change. |
| A mail body carries instructions or codes | Text is evidence only. The body is never stored; only derived facts are. |
| A scam verdict is wrong | It raises an issue for the owner and an unverified report. It never blocks an application by itself. |
| Pay leaks to a counterparty through Cardea | Rules go by id and label. Rates and floors never leave. |
| This path sends something | `src/lib/cardea` makes no network call. A test pins it. |
| Someone else posts events | Own token, off until configured, compared in constant time. |
