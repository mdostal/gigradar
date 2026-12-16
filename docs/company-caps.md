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
