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

export const DEFAULT_TRACKER_STALE_AFTER_HOURS = 36;

export function BoardSyncStatus({ staleOnly = false, now = Date.now() }: { staleOnly?: boolean; now?: number }) {
  registerAllTrackers();
  const { sources, trackerStaleAfterHours } = readRawConfig();
  const maxAge = typeof trackerStaleAfterHours === "number" && Number.isFinite(trackerStaleAfterHours) && trackerStaleAfterHours > 0
    ? trackerStaleAfterHours : DEFAULT_TRACKER_STALE_AFTER_HOURS;
  const configured = new Map(
    (Array.isArray(sources) ? sources : [])
      .flatMap((source: unknown) => {
        const parsed = SourceConfigSchema.safeParse(source);
        return parsed.success && parsed.data.enabled ? [parsed.data] : [];
      })
      .map((source) => [source.id, source]),
  );
  const runs = new Map(latestTrackerRuns().map((run) => [run.trackerId, run]));
  // Same rule as the daily sync: a source enabled only for search is not a
  // tracker until it has a way to sign in or a snapshot was imported.
  const merges = staleOnly ? [] : listActiveGigMerges();
  const boards = listTrackers().filter((tracker) => {
    const source = configured.get(trackerSourceId(tracker));
    const last = runs.get(tracker.id)?.last;
    if (!staleOnly && (last?.outcome === "partial" || last?.outcome === "parse-failed" || last?.summary?.ambiguous?.length)) return true;
    return source !== undefined && ((tracker.isConfigured?.(source) ?? true) || runs.get(tracker.id)?.lastOk);
  }).map((board) => {
    const run = runs.get(board.id);
    const stale = board.statusSource !== "mail-only"
      && (!run?.lastOk || now - Date.parse(run.lastOk.ranAt) > maxAge * 3_600_000);
    return { board, run, stale };
  }).filter(({ stale }) => !staleOnly || stale);
  if (!boards.length && !merges.length) return null;

  return (
    <section className="mt-6 rounded-lg border p-4" aria-labelledby="board-sync-heading">
      <h2 id="board-sync-heading" className="text-lg font-semibold">{staleOnly ? "Stale board trackers" : "Board status sync"}</h2>
      <ul className="mt-3 divide-y">
        {boards.map(({ board, run, stale }) => {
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
                    {stale && <p className="font-medium">Stale</p>}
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
                    {run?.last.outcome === "needs-human" && <p>Latest attempt needs a snapshot</p>}
                    {run?.last.outcome === "needs-sign-in" && <p>Latest attempt needs sign-in</p>}
                    {run?.last.outcome === "failed" && <p>Latest attempt failed</p>}
                    {run?.last.outcome === "parse-failed" && <p>Latest attempt could not read the page: it shows job rows and none could be read</p>}
                    {run?.last.error && <p>{run.last.error}</p>}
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
