import { evaluateCodeFreshness } from "@/lib/status/code-freshness";

export function CodeFreshnessBanner() {
  const report = evaluateCodeFreshness();
  if (!report.hasWarnings) return null;

  return (
    <details
      role="status"
      className="group mb-3 rounded-md border border-theme-warn-border bg-amber-500/10 px-3 py-1.5 text-sm text-theme-text"
    >
      <summary className="flex min-h-6 max-sm:min-h-11 cursor-pointer list-none items-center gap-2 [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true">▲</span>
        <span className="font-medium">Gig Radar processes are out of step</span>
        <span className="text-xs text-theme-text-dim">
          {report.warnings.length} {report.warnings.length === 1 ? "issue" : "issues"} · <span className="underline group-open:hidden">how to fix</span>
          <span className="hidden underline group-open:inline">hide</span>
        </span>
      </summary>
      <ul className="mt-1.5 list-disc space-y-1 pb-1 pl-5 text-xs">
        {report.warnings.map((w, idx) => (
          <li key={`${w.kind}-${w.pid ?? idx}`}>
            <span>{w.message}</span>
            {w.restartStep ? <span className="ml-1 font-medium">{w.restartStep}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}
