# Employer application limits (PANT-2749 / PANT-2752, #433)

Use a single company identity across memory, inbox, queue and submission. An
explicit apply.companyCaps entry wins over stored manual, email and research
policies, then presets. Set apply.useBuiltInCompanyCaps to false to disable
presets. Review employer rules before relying on them. Only Google's rolling
limit was independently confirmed during implementation. Other example
budgets come from #433 and link to employer recruiting sites for review.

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
