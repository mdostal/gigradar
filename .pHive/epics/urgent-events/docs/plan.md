# Urgent events (PANT-4904)

Goal: the few events that deserve it reach the owner by text at once.
GigRadar decides; Cardea sends, over the PANT-4785 adapter.

Done when tests cover each of the six kinds, a cold sender posing as an
offer, a duplicate, and Cardea unreachable (stays pending, shows here).

- Decisions: `src/lib/urgent/decide.ts` (rules in `rules.ts`), log table
  `urgent_alerts`, hooked into `src/lib/cardea/ingest.ts` after an event is
  taken. `src/lib/cardea/` itself still makes no network call.
- Delivery: `src/lib/urgent/deliver.ts`, run by the scheduler every
  minute (the event route stays a one-line, owner-pinned handler).
- Surfaces: Issues page panel, MCP `list_urgent_alerts`,
  `report_account_problem`, `report_blocked_run`, `clear_blocked_run`,
  `send_urgent_alerts`.
- Settings: `urgentAlerts` (schema version 10).
- Open: Cardea to confirm the alert payload (`docs/urgent-events.md`);
  until its texts are live (~2027-01-21) the route stays unset.
