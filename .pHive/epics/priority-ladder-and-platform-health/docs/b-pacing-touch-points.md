# PANT-3117 · Grill point 2

The merged prune already has the refreshed gig. Exempt only leveled out-of-band items and test red, low-fit and stale independently. Queue listing is a state snapshot. Point callers to the batch preview for send order.

The merged store peek takes a ranking callback. Share the claim's ranking and comparator, including its opt-in score and legacy fallback. Check the queue row for row. Recover stale leases before selection because the peek cannot release them. Keep the durable key, summary and guarded drain. Freeze platform allowances, decrement on submissions only and bound attempts by initial queue sizes. Recheck the switch before each claim.

Verify with fake submissions across levels and platforms, exhausted budgets and a mid-run switch. Measure four peeks over 300 rows. Run the full unit suite, typecheck, apply eval and build. No target or scoring changes.

## Baseline

On the shared runtime, five consecutive rounds of four platform peeks took 1881, 1717, 1321, 1398 and 1583 ms wall time (median 1583 ms). Each round read the same 300 queued gigs split evenly across four platforms, with distinct employers and one configured level. This measures selection alone under contention, excluding fixture creation and submission.
