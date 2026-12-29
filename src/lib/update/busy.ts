// What a restart would cut off right now (#667). The updater restarts only
// when this list is empty; otherwise it waits, or asks the owner.
import { listApplyQueue } from "../store/apply-queue.js";
import { getLatestAdapterRun } from "../store/adapter-runs.js";
import { getActiveInterviewSession } from "../store/career-interviews.js";
import type { DbOption } from "../store/gigs.js";
import { listWorkInProgress } from "../store/work-in-progress.js";

export type BusyKind = "scan" | "apply" | "mail-sweep" | "interview";

export interface BusyWork {
  kind: BusyKind;
  since: string;
  /** Plain language, for the dashboard and the question to the owner. */
  label: string;
}

/** An open interview counts as being recorded while it was touched this recently. */
export const INTERVIEW_IDLE_MS = 30 * 60 * 1000;
/** A run started over HTTP that never finished stops counting after this long. */
const RUN_STALE_MS = 2 * 60 * 60 * 1000;

const LABELS: Record<BusyKind, string> = {
  scan: "a scan is running",
  apply: "an application is being filled in",
  "mail-sweep": "the mail sweep is running",
  interview: "a career interview is being recorded",
};

export function findBusyWork(opts: DbOption & { now?: Date; alive?: (pid: number) => boolean } = {}): BusyWork[] {
  const now = opts.now ?? new Date();
  const db = opts.db ? { db: opts.db } : {};
  const busy: Array<Omit<BusyWork, "label">> = [];

  for (const mark of listWorkInProgress({ ...db, now, alive: opts.alive })) busy.push({ kind: mark.kind, since: mark.startedAt });

  for (const item of listApplyQueue({ state: "running" }, db)) {
    if (item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) > now.getTime()) busy.push({ kind: "apply", since: item.claimedAt ?? item.updatedAt });
  }

  const run = getLatestAdapterRun({ ...db, status: "running" });
  if (run && now.getTime() - Date.parse(run.startedAt) < RUN_STALE_MS) busy.push({ kind: "scan", since: run.startedAt });

  const interview = getActiveInterviewSession(db);
  if (interview && now.getTime() - Date.parse(interview.updatedAt) < INTERVIEW_IDLE_MS) busy.push({ kind: "interview", since: interview.updatedAt });

  return busy.map((work) => ({ ...work, label: LABELS[work.kind] }));
}
