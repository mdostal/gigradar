import type { Scoreboard } from "@/lib/metrics/scoreboard";

function pct(rate: number | null): string {
  return rate === null ? "—" : `${Math.round(rate * 1000) / 10}%`;
}

/**
 * The applications scoreboard, compact and read-only (PANT-2768). The full
 * view is the open_scoreboard MCP App in T3; every number here comes from
 * loadScoreboard(), the same computation get_scoreboard returns.
 */
export function ScoreboardSection({ board }: { board: Scoreboard }) {
  const { done, inFlight, outcomes } = board;
  const r = outcomes.response;
  const cell = "rounded-lg border border-theme-surface-border bg-theme-surface px-3 py-2";
  const stats: [string, string | number][] = [
    ["Applications", done.total],
    ["No response", `${r.noResponse} (${pct(r.noResponseRate)})`],
    ["Replied", `${r.replied} (${pct(outcomes.replyRate)})`],
    ["Ever past applied", outcomes.everPastApplied],
    ["Median days to reply", outcomes.medianDaysToFirstReply ?? "—"],
    ["Queued", inFlight.queue.queued],
    ["Waiting on a reply", inFlight.waitingOnReply.total],
    ["Open questions", inFlight.openNeedsAnswer],
  ];
  return (
    <div className="mt-3 flex flex-col gap-3 text-sm">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {stats.map(([label, value]) => (
          <div key={label} className={cell}>
            <dt className="text-xs text-theme-text-dim">{label}</dt>
            <dd className="font-theme-mono text-lg text-theme-text">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="text-theme-text-dim">
        By channel:{" "}
        {board.groups
          .filter((g) => done.byGroup[g.id] > 0)
          .map((g) => `${g.label} ${done.byGroup[g.id]}`)
          .join(" · ") || "none yet"}
        . No response counts every application without a reply, expired listings included; {r.withdrawn} withdrawn
        {done.undated > 0 ? `; ${done.undated} undated application${done.undated === 1 ? "" : "s"} in the total` : ""}.
      </p>
    </div>
  );
}
