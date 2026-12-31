import type { DatabaseSync } from "node:sqlite";
import type { Batch, Company, Outcome } from "../funnel/adapter.js";

/** The company the owner last approved for this opportunity. */
export function approvedTarget(db: DatabaseSync, plugin: string, opportunityId: string): Company | null {
  const row = db.prepare("SELECT target FROM funnel_batches WHERE plugin=? AND opportunity=? ORDER BY rowid DESC LIMIT 1").get(plugin, opportunityId);
  return row ? JSON.parse(String(row.target)) as Company : null;
}

export function funnelLedger(db: DatabaseSync, plugin: string) {
  return {
    approveTarget(id: string, target: Company) {
      db.prepare("INSERT INTO funnel_batches(id,plugin,opportunity,target) VALUES(?,?,?,?)")
        .run(id, plugin, target.opportunityId, JSON.stringify(target));
    },
    approveDispatch(agent: string, batch: Batch) {
      const result = db.prepare(`UPDATE funnel_batches SET dispatch=?, dispatch_approved_at=CURRENT_TIMESTAMP
        WHERE id=? AND plugin=? AND opportunity=? AND dispatch IS NULL`)
        .run(JSON.stringify({ agent, batch }), batch.batchId, plugin, batch.opportunityId);
      if (!result.changes) throw new Error("Missing target approval or duplicate dispatch");
    },
    sent(id: string) {
      db.prepare("UPDATE funnel_batches SET sent_at=CURRENT_TIMESTAMP WHERE id=? AND plugin=? AND dispatch IS NOT NULL")
        .run(id, plugin);
    },
    record(event: Outcome, stage: string) {
      const batch = db.prepare("SELECT opportunity FROM funnel_batches WHERE id=? AND plugin=? AND sent_at IS NOT NULL")
        .get(event.batchId, plugin);
      if (!batch) throw new Error("Outcome does not belong to a dispatched batch");
      const payload = JSON.stringify(event);
      db.prepare(`INSERT INTO funnel_outcomes(batch_id,event_id,payload,stage)
        VALUES(?,?,?,?) ON CONFLICT(batch_id,event_id) DO NOTHING`).run(event.batchId, event.id, payload, stage);
      const row = db.prepare("SELECT payload,synced_at FROM funnel_outcomes WHERE batch_id=? AND event_id=?")
        .get(event.batchId, event.id);
      if (row?.payload !== payload) throw new Error("Conflicting outcome replay");
      return row.synced_at ? null : String(batch.opportunity);
    },
    synced(event: Outcome) {
      db.prepare("UPDATE funnel_outcomes SET synced_at=CURRENT_TIMESTAMP WHERE batch_id=? AND event_id=?")
        .run(event.batchId, event.id);
    },
    cursor() {
      return (db.prepare("SELECT cursor FROM funnel_cursors WHERE plugin=?").get(plugin)?.cursor as string) ?? null;
    },
    advance(previous: string | null, cursor: string) {
      const result = previous === null
        ? db.prepare("INSERT OR IGNORE INTO funnel_cursors(plugin,cursor) VALUES(?,?)").run(plugin, cursor)
        : db.prepare("UPDATE funnel_cursors SET cursor=? WHERE plugin=? AND cursor=?").run(cursor, plugin, previous);
      if (!result.changes) throw new Error("Concurrent funnel sync");
    },
  };
}
