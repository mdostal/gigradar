# Employer application limits (PANT-2749 / PANT-2752, #433)

Use a single company identity across memory, inbox, queue and submission. An
explicit apply.companyCaps entry wins over stored manual, email and research
policies, then presets. Set apply.useBuiltInCompanyCaps to false to disable
presets. [Google Careers Help](https://support.google.com/googlecareers/answer/6095391)
documents three jobs in a rolling 30 days. An [older Coinbase posting](https://www.coinbase.com/careers/positions/6682725?gh_jid=6682725)
listed four in 30 days. Confirm current rules before relying on these budgets.
The Meta, Amazon and Stripe values are suggestions from #433. Their recruiting
links are starting points for review and do not substantiate the numbers.

An email with only a waiting period creates a hold without inventing a
rolling policy. Months are treated as 30 days. A notice with only a count
uses a 30-day hold. When a slot depends on a pending submission, the queue
rechecks in one minute. Clearing a hold leaves the rolling limit in force.

## Design and acceptance

- Ingest a Coinbase four-in-30 notice twice. Persist one policy, freeze, queue
  delay and warning. Store message references only. Ignore quoted and sent
  text, avoid treating shared ATS domains as companies, protect manual rules.
- Count dated submissions in the open trailing window and distinct unresolved
  gigs. Ignore a worker's own reservation during submission. Check the final
  slot inside SQLite BEGIN IMMEDIATE. Test contention and exact expiry.
- Gate enqueue, autofire, agent checks and T3. Skip blocked jobs before leasing
  so unrelated employers can proceed. Never block recording completed work.
- Verify management tool annotations offline. Role ranking and research
  belong to #434 and #435. No live applications are needed for verification.

## Best-fit role locking (#434)

A capped employer's slots go to its best-fitting open roles, not to the
first one queued. `src/lib/apply/company-slots.ts` ranks each employer's
open roles (`new`, still listed, no application, not being applied to) by
fit: match score 60%, tier 20%, posted pay against the best-paid sibling
20% (an unverified pay anomaly counts as unknown). It then locks as many as
the employer has slots left and waitlists the rest. Plans live in
`company_role_locks` (one row per role: `locked`, `waitlisted` or
`released`, `auto` or `manual`, rank, fit, holdback end and the reason).

`apply.companySlots` tunes it:

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Off: no role is held back for a sibling. |
| `holdbackHours` | `12` (0–168) | An auto-locked role at a capped employer waits this long after it was first seen, so a better sibling found in the same window can take the slot. |
| `reserveBestFitSlots` | `1` (0–10) | Slots kept back for the best fit. A reserved slot goes only to a role whose fit reaches `immediateReleaseFitScore`, or once that role's holdback has passed. |
| `immediateReleaseFitScore` | `0.85` | Fit at which a role may use a reserved slot at once. |
| `defaultMaxOpenPerCompany` | unset (1–20) | Budget for employers with no cap: this many open applications (applied or interviewing) at a time. |
| `autoPromoteWaitlisted` | `true` | Off: a waitlisted role stays waitlisted until the owner locks it. |

Plans are recomputed when the queue claims an item, when auto-fire checks a
role, when auto-draft picks roles and once per scheduler cycle. Closing,
ignoring or applying to a locked role therefore promotes the best
waitlisted sibling on the next read; no hook is needed. Waitlisted roles are
only deferred on the queue (`company-slot-waitlisted`, or
`company-slot-holdback` until a lock's holdback ends), never dropped.

- **Claim.** `nextApplyItem()` checks the employer cap first, then the
  slot: a waitlisted or held-back row is skipped. A row flagged
  `needsCheck` is always handed out, whatever its slot.
- **Auto-fire.** `graduated` and `auto` stop on a waitlisted or held-back
  role. `on-approval` is the owner's own pick and is not gated.
- **Auto-draft** drafts only locked roles (holdback allowed: drafting
  spends nothing).
- **Daily brief** leaves out waitlisted roles and notes "+N waitlisted
  siblings at <Company>" on the locked ones, from the stored plan.
- **Owner locks.** `lock_company_roles` pins roles at one employer: they
  are locked at once with no holdback, survive every rebalance, and put the
  employer's other roles on the waitlist until the pins close.
  `get_company_slot_plan` shows the plan without saving it.
