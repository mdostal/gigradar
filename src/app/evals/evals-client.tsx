"use client";

import { useState, useTransition } from "react";
import { runApplyEvalsAction } from "./actions";
import { DRAFT_CHECKS } from "@/lib/evals/draft-quality/checks";
import type { SuiteView } from "./evals-view";

const buttonClass =
  "rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-xs font-medium text-theme-text transition-colors hover:bg-theme-surface-raised disabled:opacity-50";

function scoreClass(percent: number): string {
  return percent === 100 ? "text-theme-ok-fg" : "text-theme-err-fg";
}

export function EvalsClient({ suites }: { suites: SuiteView[] }) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  function handleRun() {
    startTransition(async () => {
      const result = await runApplyEvalsAction();
      if (result.ok) {
        setMessage({ ok: result.data.passed, text: result.data.passed ? "All fixtures pass." : "Some fixtures fail; see below." });
      } else {
        setMessage({ ok: false, text: result.error });
      }
    });
  }

  return (
    <main className="mx-auto max-w-5xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-theme-text">Apply quality</h1>
          <p className="text-sm text-theme-text-dim">
            Form-fill replay and synthetic draft checks.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={handleRun} disabled={isPending} className={buttonClass}>
            {isPending ? "Running…" : "Run evals now"}
          </button>
          {message && (
            <p role={message.ok ? "status" : "alert"} className={`text-xs ${message.ok ? "text-theme-ok-fg" : "text-theme-err-fg"}`}>
              {message.text}
            </p>
          )}
        </div>
      </div>

      {suites.length === 0 && (
        <p className="mt-6 text-sm text-theme-text-dim">
          No eval run recorded yet. Press “Run evals now”, or run <code>npm run eval:apply -- --record</code>.
        </p>
      )}

      {suites.map(({ draftQuality, ...s }) => (
        <section key={s.suite} className="mt-6 rounded-md border border-theme-surface-border bg-theme-surface p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold text-theme-text">
              {s.suite === "builtin" ? "Built-in suite" : `Suite: ${s.suite}`}
            </h2>
            <p className="text-xs text-theme-text-dim">
              {s.candidate} · {new Date(s.ranAt).toLocaleString()}
            </p>
          </div>
          <div className="mt-2 flex flex-wrap gap-x-8 gap-y-2">
            <p className={`mt-1 text-2xl font-semibold ${scoreClass(s.scorePercent)}`}>
              {s.scorePercent}%{" "}
              <span className="text-sm font-normal text-theme-text-dim">
                Form-fill · {s.fixturesPassed}/{s.fixturesTotal} forms pass
              </span>
            </p>
            {draftQuality && (
              <p className={`mt-1 text-2xl font-semibold ${scoreClass(Math.round(100 * draftQuality.passed / draftQuality.results.length))}`}>
                {Math.round(100 * draftQuality.passed / draftQuality.results.length)}%{" "}
                <span className="text-sm font-normal text-theme-text-dim">
                  Draft quality · {draftQuality.passed}/{draftQuality.results.length} prompts pass
                </span>
              </p>
            )}
          </div>
          {draftQuality && (
            <div className="mt-3 text-sm text-theme-text">
              <h3 className="font-medium">Draft checks · {draftQuality.candidate}</h3>
              <ul className="mt-1 space-y-1">
                {(Object.keys(DRAFT_CHECKS) as Array<keyof typeof DRAFT_CHECKS>).map((key) => (
                  <li key={key}>
                    {DRAFT_CHECKS[key]} · {draftQuality.results.filter((r) => r.checks[key]).length}/{draftQuality.results.length}
                  </li>
                ))}
              </ul>
              <ul className="mt-2 space-y-1 text-xs text-theme-text-dim">
                {draftQuality.results.map((r) => (
                  <li key={r.id}>
                    {r.id} · {r.pass ? "Pass" : "Fail"} · Voice distance {r.adaptedDistance ?? "—"} vs {r.baselineDistance ?? "—"} without content
                  </li>
                ))}
              </ul>
            </div>
          )}
          <table className="mt-3 w-full text-sm">
            <tbody>
              {s.checks.map((c) => (
                <tr key={c.id} className="border-t border-theme-surface-border">
                  <td className="py-1 text-theme-text">{c.label}</td>
                  <td className={`py-1 text-right ${c.passed === c.total ? "text-theme-ok-fg" : "text-theme-err-fg"}`}>
                    {c.passed}/{c.total}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.failures.length > 0 && (
            <div className="mt-3">
              <h3 className="text-sm font-semibold text-theme-err-fg">Failures</h3>
              <ul className="mt-1 space-y-1 text-xs text-theme-text">
                {s.failures.map((f, i) => (
                  <li key={i}>
                    <span className="font-mono">{f.fixtureId}</span> ({f.platform}) · {f.check}: {f.problem}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.history.length > 0 && (
            <p className="mt-3 text-xs text-theme-text-dim">
              Earlier: {s.history.map((h) => `${h.scorePercent}% form-fill${h.draftQuality ? `, ${h.draftQuality.passed}/${h.draftQuality.total} draft prompts` : ""} (${new Date(h.ranAt).toLocaleDateString()})`).join(" · ")}
            </p>
          )}
        </section>
      ))}
    </main>
  );
}
