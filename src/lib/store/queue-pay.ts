import type { DatabaseSync } from "node:sqlite";

/** Refresh the pay sort key without changing a claim, lease or retry time. */
export function refreshQueuePay(db: DatabaseSync, key: string, annualPay: number | null) {
  db.prepare("UPDATE apply_queue SET pay_top = ? WHERE gig_key = ? AND state <> 'done' AND pay_top IS NOT ?")
    .run(annualPay, key, annualPay);
}
