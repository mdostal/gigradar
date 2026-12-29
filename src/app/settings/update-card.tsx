"use client";

// The update card (#667): running version, newest version, last result, and
// a Restore button while a snapshot exists. A breaking update shows what
// changes and needs a second, explicit click.
import { useState, useTransition } from "react";
import type { UpdateOverview } from "@/lib/update/overview";
import { breakingSummary, confirmBreakingLabel } from "@/lib/update/plan-text";
import { requestRestoreAction, requestUpdateAction } from "./update-actions";

const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1.5 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";
const PRIMARY =
  "rounded-md border border-brand-accent bg-brand-accent px-3 py-1.5 text-sm font-medium text-theme-accent-ink hover:bg-brand-accent/90 disabled:opacity-50";

const BAD = new Set(["failed", "rolled-back", "rollback-failed", "restore-failed"]);

export function UpdateCard({ overview }: { overview: UpdateOverview }) {
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const { plan, last } = overview;
  const latest = overview.snapshots[0];
  const waiting = overview.pending || sent !== null;

  function run(label: string, action: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null);
    startTransition(async () => {
      const result = await action();
      if (result.ok) setSent(label);
      else setError(result.error ?? "The request failed.");
    });
  }

  const facts = [
    { label: "Running", value: overview.running },
    { label: "Newest", value: plan ? `${plan.target}${plan.kind === "breaking" ? " (breaking)" : ""}` : overview.checkError ? "Could not check" : "Up to date" },
    { label: "Last result", value: last ? `${last.status} · ${last.at.slice(0, 16).replace("T", " ")}` : "None yet" },
  ];

  return (
    <div className="mt-3 flex flex-col gap-3 rounded-lg border border-theme-surface-border bg-theme-surface p-4">
      <dl className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt className="text-xs text-theme-text-dim">{fact.label}</dt>
            <dd className="mt-0.5 font-theme-mono text-sm font-semibold text-theme-text">{fact.value}</dd>
          </div>
        ))}
      </dl>
      {last && <p className={`text-sm ${BAD.has(last.status) ? "text-theme-err-fg" : "text-theme-text-dim"}`}>{last.message}</p>}
      {overview.checkError && <p className="text-sm text-theme-text-dim">The release feed could not be read: {overview.checkError}</p>}
      {error && (
        <div role="alert" className="rounded-md border border-theme-err-border bg-theme-err-bg p-3 text-sm text-theme-err-fg">
          {error}
        </div>
      )}
      {waiting && (
        <p role="status" className="text-sm text-theme-text">
          {sent ?? "An update or restore"} is queued. It waits for any running scan, apply run, mail sweep or interview, then restarts the dashboard. Reload in a few minutes.
        </p>
      )}

      {plan && overview.canUpdate && !waiting && (
        <div className="flex flex-col gap-2">
          {plan.kind === "breaking" && (
            <div className="rounded-md border border-theme-err-border bg-theme-err-bg p-3 text-sm text-theme-err-fg">
              <p className="font-medium">{breakingSummary(plan.target)}</p>
              <ul className="mt-1 list-disc pl-5">
                {plan.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {plan.kind === "breaking" && !confirming ? (
              <button type="button" className={BUTTON} disabled={isPending} onClick={() => setConfirming(true)}>
                Review and update to {plan.target}
              </button>
            ) : (
              <button
                type="button"
                className={PRIMARY}
                disabled={isPending}
                onClick={() => run(`The update to ${plan.target}`, () => requestUpdateAction({ target: plan.target, confirmBreaking: plan.kind === "breaking" }))}
              >
                {plan.kind === "breaking" ? confirmBreakingLabel(plan.target) : `Update to ${plan.target}`}
              </button>
            )}
          </div>
        </div>
      )}
      {plan && !overview.canUpdate && (
        <p className="text-sm text-theme-text-dim">
          This install does not run as a service, so it updates by hand: <code className="font-theme-mono">git pull</code>, then{" "}
          <code className="font-theme-mono">npm ci &amp;&amp; npm run build</code>, then restart. See docs/updates.md.
        </p>
      )}

      {latest && overview.canUpdate && !waiting && (
        <div className="flex flex-wrap items-center gap-2 border-t border-theme-surface-border pt-3">
          <span className="text-sm text-theme-text-dim">
            Snapshot from {latest.createdAt.slice(0, 16).replace("T", " ")} ({latest.fromVersion}), kept until {latest.expiresAt.slice(0, 10)}.
          </span>
          <button
            type="button"
            className={BUTTON}
            disabled={isPending}
            onClick={() => {
              if (window.confirm(`Put back the data and code from ${latest.createdAt.slice(0, 16).replace("T", " ")}? Changes since then are lost.`)) {
                run("The restore", () => requestRestoreAction({ snapshotId: latest.id }));
              }
            }}
          >
            Restore
          </button>
        </div>
      )}
    </div>
  );
}
