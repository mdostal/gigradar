import { getGig } from "@/lib/store/gigs";
import { listActiveGigMerges } from "@/lib/store/gig-merges";
import { GigMergeControls, UndoGigMergeButton } from "./gig-merge-controls";
import { readRawConfig } from "@/lib/config/save";
import { SourceConfigSchema } from "@/lib/config/schema";
import { latestTrackerRuns } from "@/lib/store/tracker-runs";
import { registerAllTrackers } from "@/lib/trackers/register-all";
import { listTrackers, trackerSourceId } from "@/lib/trackers/tracker";

const utcDate = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

export function BoardSyncStatus() {
  registerAllTrackers();
  const { sources } = readRawConfig();
  const configured = new Map(
    (Array.isArray(sources) ? sources : [])
      .flatMap((source: unknown) => {
        const parsed = SourceConfigSchema.safeParse(source);
        return parsed.success && parsed.data.enabled ? [parsed.data] : [];
      })
      .map((source) => [source.id, source]),
  );
  const runs = new Map(latestTrackerRuns().map((run) => [run.trackerId, run]));
  const merges = listActiveGigMerges();
  const boards = listTrackers().flatMap((tracker) => {
    const source = configured.get(trackerSourceId(tracker));
    return runs.has(tracker.id) || (source && (tracker.isConfigured?.(source) ?? true)) ? [tracker] : [];
  });
  if (!boards.length && !merges.length) return null;
  return (
    <section className="mt-6 rounded-lg border p-4" aria-labelledby="board-sync-heading">
      <h2 id="board-sync-heading" className="text-lg font-semibold">Board status sync</h2>
      <ul className="mt-3 divide-y">
        {boards.map((board) => {
          const run = runs.get(board.id);
          const lastOk = run?.lastOk;
          const changes = lastOk?.summary;
          return (
            <li key={board.id} className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr]">
              <span className="font-medium">{board.label}</span>
              <div className="text-sm">
                {board.statusSource === "mail-only" ? (
                  <span>Status source: application email</span>
                ) : (
                  <>
                    {lastOk ? (
                      <p>Last successful sync <time dateTime={lastOk.ranAt}>{utcDate.format(new Date(lastOk.ranAt))} UTC</time></p>
                    ) : <p>No successful sync yet</p>}
                    {changes && (
                      <p className="text-muted-foreground">
                        {changes.moved} moved · {changes.found} newly found · {changes.unmatched} unmatched · {changes.unknownLabels} unknown labels
                      </p>
                    )}
                    {run?.last.outcome === "partial" && run.last.summary && (
                      <p>Latest sync was partial. Read {run.last.summary.rows} of {run.last.summary.reportedRows} reported rows.</p>
                    )}
                    {!!run?.last.summary?.ambiguous?.length && (
                      <ul aria-label="Ambiguous tracker rows" className="mt-1 list-disc pl-5">
                        {run.last.summary.ambiguous.map((keys, index) => {
                          const available = keys.filter((key) => getGig(key));
                          return (
                            <li key={index}>
                              Ambiguous row fits {keys.join(", ")}
                              {available.length > 1 && <GigMergeControls key={available.join("|")} candidateKeys={available} />}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    {run?.last.outcome === "needs-human" && <p>Latest attempt needs verification</p>}
                    {run?.last.outcome === "needs-sign-in" && <p>Latest attempt needs sign-in</p>}
                    {run?.last.outcome === "failed" && <p>Latest attempt failed</p>}
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {merges.length > 0 && (
        <>
          <h3 className="mt-3 font-medium">Gig merges</h3>
          <ul className="mt-1 space-y-2 text-sm">
            {merges.map((merge) => (
              <li key={merge.id}>
                {merge.duplicateKey} merged into {merge.keepKey}
                <UndoGigMergeButton id={merge.id} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
