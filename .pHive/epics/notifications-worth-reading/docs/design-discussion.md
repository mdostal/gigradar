# Notifications worth reading: triage, plan and grill (PANT-4782)

## Triage

`persistIssue()` stores an issue and fires a desktop popup in the same call,
for every severity. Issues are deduplicated only against OPEN ones, and a
source's issues are resolved whenever it succeeds, so an intermittent fault
pops up again on every relapse. The nightly status sync raises its summary
even when nothing changed. Root cause: storing and interrupting are one act.

## Plan

1. `persistIssue()` stores and records a *notification event*. It never
   sends a popup itself.
2. `src/lib/notify/events.ts`: the `notification_events` table. A unique
   `event_key` makes an event tellable once, ever.
3. `src/lib/notify/outages.ts`: the `source_outages` table. Each fetch,
   tracker sync or mailbox sweep reports success or failure; a success
   deletes the outage. An outage becomes one event when it has lasted
   `sourceDownAfterHours`, or when a sign-in block survived a retry.
4. `src/lib/notify/deliver.ts`: the only sender of popups. A minute tick
   applies the person's settings: on / summary / off, quiet hours, daily
   maximum, and sends the daily summary.
5. `Config.notify` gains the settings; `/settings/notifications` shows them.
6. Popups open a page on click where the desktop supports it.

## Grill

- *A crash between claim and send loses a popup.* Accepted: claiming first
  means a popup is never repeated. The event stays visible under "Recent".
- *The maximum could hide an interview.* Over the limit, an event moves to
  the summary; it is never dropped. The most urgent kinds are sent first.
- *Quiet hours and a call at 07:30.* Calls starting soon may break quiet
  hours, as a visible setting (default on).
- *First run floods the person with old replies.* Replies need to have
  arrived after the feature's first tick, and within the last 48 hours.
- *Signed out: one sign-in page is not proof.* GoFractional showed a
  verification page while signed in. Two consecutive sign-in failures at
  least 30 minutes apart are needed, with no successful session check since.
- *A source flaps around the 24 h limit.* A success deletes the outage, so
  the clock restarts; a source that works sometimes is never "down".
- *A computer asleep for two days.* An outage needs at least two failures
  and a recent one, not only elapsed time.
- *The scheduler itself is dead.* The external watchdog script also runs the
  sender, so its findings still arrive.
- *Existing `notifyOnGreenMatch: true` users.* Keeps meaning "on" for the
  new-match kind until they choose a mode.
- *Webhook.* Unchanged for issues of severity `error`. The no-change status
  sync is no longer an error, so it no longer reaches the webhook.
- *Plain macOS notifications cannot be clicked.* With `terminal-notifier`
  installed they can; without it the popup names the page to open.

## Out of scope

Push to phones, email delivery of the summary, per-source settings.
