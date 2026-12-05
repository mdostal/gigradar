import { ASSESSMENT_KIND_LABELS } from "@/lib/assessments/kinds";
import type { AssessmentAnalytics } from "@/lib/metrics/assessment-analytics";

// What-works analytics for assessment invites (PANT-1966): counts by kind
// and by the verdict the owner's assessment policy gives each invite.
export function AssessmentAnalyticsPanel({ analytics }: { analytics: AssessmentAnalytics }) {
  const rows = analytics.byKind.filter((row) => row.total > 0);
  return (
    <section className="mt-8" aria-labelledby="assessment-analytics-heading">
      <h3 id="assessment-analytics-heading" className="font-semibold">Assessment invites</h3>
      {analytics.total === 0 ? (
        <p className="mt-2 text-sm text-theme-text-dim">No assessment invites in this range.</p>
      ) : (
        <>
          <p className="mt-1 text-sm text-theme-text-dim">
            {analytics.total} invites: {analytics.byVerdict.take} worth taking, {analytics.byVerdict.decline} declined by the policy, {analytics.byVerdict.ask} left for you.
            {" "}{analytics.beforeConversation} came before any conversation; {analytics.declined} you declined.
          </p>
          <table className="mt-2 text-sm">
            <thead>
              <tr className="text-left text-theme-text-dim">
                <th className="pr-4 font-normal">Kind</th><th className="pr-4 font-normal">Take</th>
                <th className="pr-4 font-normal">Decline</th><th className="pr-4 font-normal">Ask</th><th className="font-normal">Total</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.kind}>
                  <td className="pr-4">{row.kind === "unknown" ? "Not stated" : ASSESSMENT_KIND_LABELS[row.kind]}</td>
                  <td className="pr-4">{row.take}</td><td className="pr-4">{row.decline}</td>
                  <td className="pr-4">{row.ask}</td><td>{row.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
