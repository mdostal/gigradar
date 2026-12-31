# Urgent events: GigRadar decides, Cardea texts (PANT-4904)

A few events deserve a text to the owner at once. GigRadar decides which;
Cardea sends the text. The two join over HTTP (the Cardea adapter,
PANT-4785), never a shared database.

## What counts

Only these six, and only from a person, company or job already on file:

| Kind | When |
| --- | --- |
| `offer` | An offer, or "you got the role". |
| `booking-soon` | A call or interview in the next 48 hours was booked, moved or cancelled (a move away from a time in the next 48 hours counts too). |
| `due-soon` | An answer or a signature is due today or tomorrow (the owner's time), from a mail or from a call's agreed next step. |
| `work-ready` | Paid work is ready to start, or about to lapse (within a week). |
| `account-problem` | A security or payment problem on one of the owner's accounts (`config.accounts`), confirmed on the site. A mail that claims one is logged and never texted: check by signing in directly, never through the mail's link, then report it with `report_account_problem`. |
| `blocked-run` | A run has waited more than `blockedRunMinutes` (default 60) on something only the owner can clear: a sign-in or a human check. Reported with `report_blocked_run`; `clear_blocked_run` cancels a text that has not gone out. |

A cold sender never triggers a text, whatever the mail says. "On file"
means a person or company in people memory, a sender or attendee whose
own domain (not a free mailbox, not an applicant-tracking system) is a
company's on file, or a job matched by a strong clue whose employer the
sender's domain belongs to. A match that rests on a link in the mail alone
does not count.

## The rules

- **One text per event, never repeated.** Each alert has a key (the offer
  per job, the booking per id, change and time, the due item per job and
  day, …). A second event with a live key is logged as a duplicate. An
  event Cardea sends again is never looked at twice.
- **The text names the event and the next step.** It is built from what
  is on file ("Platform Lead at Northwind Robotics"), never from the
  subject or the body, and holds no secret. Under 300 characters.
- **Every decision is logged**, sent or not, with why, in `urgent_alerts`:
  on the Issues page ("Urgent texts") and through `list_urgent_alerts`.
- **Settings**, all in `config.json` under `urgentAlerts`, off by default:

```json
"urgentAlerts": {
  "enabled": true,
  "kinds": ["offer", "booking-soon", "due-soon", "work-ready", "account-problem", "blocked-run"],
  "hours": { "from": "09:00", "to": "20:00" },
  "timeZone": "America/New_York",
  "send": { "url": "https://cardea.example/api/alerts", "token": "env:CARDEA_ALERT_TOKEN" },
  "blockedRunMinutes": 60
}
```

  `kinds` defaults to all six. Outside `hours` an alert waits for the next
  opening. `timeZone` falls back to `profile.timezone`, then UTC. The token
  is a reference, read only when sending and never logged or shown.

## Handing an alert to Cardea

Delivery runs every minute in the scheduler (`npm run scheduler`), so a
new alert goes out within a minute; `send_urgent_alerts` runs it by hand.
Each due alert is posted once:

```
POST <urgentAlerts.send.url>
authorization: Bearer <token>
idempotency-key: gigradar-urgent:<id>
content-type: application/json

{ "contractVersion": "1.0", "alertId": "gigradar-urgent:<id>", "kind": "offer",
  "text": "GigRadar: an offer for Platform Lead at Northwind Robotics. Next: read it in your mail and answer them.",
  "decidedAt": "2026-07-09T12:00:00.000Z", "gigKey": "exampleboard:platform-lead" }
```

Any 2xx marks it sent. Anything else (unreachable, a timeout after 10 s, a
non-2xx answer, no `send.url` yet) keeps it pending with the error, raises
an error issue ("Urgent text not sent yet") on the Issues page, and tries
again on the next run. A later success closes the issue. Cardea should
treat `alertId` as the key, so a retry after a lost answer is not a second
text.

This payload is a proposal for Cardea to confirm. Until Cardea's text
alerts are live (expected around 2027-01-21), leave `send.url` unset:
pending alerts show on the Issues page and through `list_urgent_alerts`,
and the owner's agent hands them on through the interim route.
