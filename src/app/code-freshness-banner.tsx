import { evaluateCodeFreshness } from "@/lib/status/code-freshness";

export function CodeFreshnessBanner() {
  const report = evaluateCodeFreshness();
  if (!report.hasWarnings) return null;

  return (
    <div
      role="status"
      className="mb-3 rounded-md border border-theme-warn-border bg-amber-500/10 px-4 py-2.5 text-sm text-theme-text"
    >
      <p className="font-medium">Stale or mismatched gigradar process detected</p>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-xs">
        {report.warnings.map((w, idx) => (
          <li key={`${w.kind}-${w.role ?? idx}`}>
            <span>{w.message}</span>
            {w.restartStep ? <span className="ml-1 font-medium">{w.restartStep}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
