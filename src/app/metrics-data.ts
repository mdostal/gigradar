// gigradar-command-center epic, metrics-page story. Server-side data
// loader for /metrics -- mirrors dashboard-data.ts's own loadDashboardData()
// shape exactly (same listGigs()/listDrafts() store calls, no new query
// surface needed -- every rollup in metrics-calc.ts is a pure function
// over these two arrays).
import { listApplicationLedger, listDrafts, listGigs, listStageHistory } from "@/lib/store";
import type { ApplicationLedgerEntry, StageHistoryEntry, StoredDraft, StoredGig } from "@/lib/store";

export interface MetricsData {
  gigs: StoredGig[];
  drafts: StoredDraft[];
  /** Every recorded application (#288): what submissions and stage counts are computed from. */
  applications: ApplicationLedgerEntry[];
  history: StageHistoryEntry[];
}

export function loadMetricsData(): MetricsData {
  return { gigs: listGigs(), drafts: listDrafts(), applications: listApplicationLedger(), history: listStageHistory() };
}
