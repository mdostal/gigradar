# Two for today (PANT-4817)

Two people a day at most, each picked because something dated just happened
and the owner can help. GigRadar finds the reason, picks, checks and drafts.
The owner approves exact text. Nothing in core sends.

## Slices

1. Events with a source, and ranking (`two_today_events`, `src/lib/two-today/rank.ts`)
2. "Two for today" (`/two`, plus a section on Today): reason, person, second option, draft
3. Weekly room and split by purpose
4. DealFrame: read-only tool check, adapter rebuilt on the published catalogue
5. Accepted, timer in working days, one welcome draft
6. Door for other agents: people with email address, marked as taken (owner's change of Dec 31)
7. Results by event type, role and wording
8. Paid direct-message slot, off

## Grill: what could go wrong, and the answer

| Question | Answer |
|---|---|
| A signal with no date or link | It is kept as "needs a source", never ranked. |
| DealFrame signals carry `refreshed_at` and a list of links for the whole snapshot | `refreshed_at` is not the event date. A signal counts only when its text states a full date and exactly one link belongs to the snapshot. Everything else waits for a source. |
| Fewer than two good ones | Fewer than two. There is no fallback list, only the runners-up with their reasons. |
| Same person under two rows | The check looks at every row with the same handle, or the same name at the same company. |
| Two senders at once | One check (`contactCheck`) and one hold table; reserving runs in one write transaction. |
| The check passes in the morning and changes by noon | It runs again when a person is approved, reserved, recorded as sent, or when an email is given out. |
| Welcome drafted twice after a restart | One guarded transition, `accepted` to `welcome-ready`, in a transaction. |
| A reply lands between timer and approval | Approval re-checks for newer inbound messages and refuses. |
| Text edited after approval | Any edit removes the approval. Recording a send needs the approved text. |
| An agent takes everybody | At most 25 people a day for each agent. The page shows who was given and can take them back. |
| An asker claims to be another agent | MCP is a local, single-owner transport, so the agent id is a label, not a login. It must be one the owner set up. Written in the docs. |
| Weekly room overshoot | Approved but unsent requests count as used. Recording a real send is never refused, so the count stays true. |
| Provider text that reads like an instruction | It is untrusted data: wrapped in MCP results, never used as approval. |
| Spending by accident | Metered DealFrame tools are refused when the price is unknown, or the day's limit (default 0) would be passed. |
| DealFrame can send email and run cadences | None of those tools are in the adapter's allow list. |
| A chart line nobody stated | Drawn dashed and called guessed. An unknown boss is listed apart, never invented. |
| DealFrame overwrites the chart the owner made | A chart made by hand stays; only a missing map link is filled in. |

## Not in this epic

Buying the paid LinkedIn plan, sending from core, and PANT-3898 (one outreach
list). The rows here carry person, channel, purpose, text and state, so that
list can take them over.
