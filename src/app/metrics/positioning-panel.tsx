import type { AnalyticsBucket, computeApplicationAnalytics } from "@/lib/metrics/application-analytics";
import type { recurringScreeningBlockers } from "@/lib/metrics/screening-blockers";
import type { StoredGig } from "@/lib/store";

type Analytics = ReturnType<typeof computeApplicationAnalytics>;
export type ScreeningBlockers = ReturnType<typeof recurringScreeningBlockers>;
type GigsByKey = ReadonlyMap<string, StoredGig>;

function percent(count: number, total: number) {
  return new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 }).format(count / total);
}

function ApplicationList({ keys, gigs }: { keys: readonly string[]; gigs: GigsByKey }) {
  return (
    <details>
      <summary className="cursor-pointer text-theme-accent">{keys.length} {keys.length === 1 ? "application" : "applications"}</summary>
      <ul className="mt-1 max-h-64 list-disc space-y-1 overflow-y-auto pl-5">
        {keys.map((key) => {
          const gig = gigs.get(key);
          return <li key={key}>
            {gig && /^https?:\/\//i.test(gig.url)
              ? <a href={gig.url} className="underline">{gig.title || key}</a>
              : gig?.title || key}
            {gig?.company && <span className="text-theme-text-dim"> · {gig.company}</span>}
          </li>;
        })}
      </ul>
    </details>
  );
}

function Distribution({ label, buckets, cohortSize }: {
  label: string;
  buckets: AnalyticsBucket[];
  cohortSize: number;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <caption className="pb-2 text-left font-semibold">{label}</caption>
        <thead className="bg-theme-surface text-theme-text-dim">
          <tr>
            {["Group", "Applied (% of cohort)", "Replies (% of group)", "Interviews (% of group)"].map((heading) =>
              <th scope="col" className="px-3 py-2 font-medium" key={heading}>{heading}</th>)}
          </tr>
        </thead>
        <tbody>
          {[...buckets].sort((a, b) => b.applied - a.applied || a.label.localeCompare(b.label)).map((bucket) =>
            <tr key={bucket.label} className="border-b border-theme-surface-border">
              <th scope="row" className="px-3 py-2 font-medium">{bucket.label}</th>
              <td className="px-3 py-2 tabular-nums">{bucket.applied} ({percent(bucket.applied, cohortSize)})</td>
              <td className="px-3 py-2 tabular-nums">{bucket.responded} ({percent(bucket.responded, bucket.applied)})</td>
              <td className="px-3 py-2 tabular-nums">{bucket.interview} ({percent(bucket.interview, bucket.applied)})</td>
            </tr>)}
        </tbody>
      </table>
    </div>
  );
}

export function PositioningPanel({ analytics, gigs, blockers }: {
  analytics: Analytics;
  gigs: readonly StoredGig[];
  blockers: ScreeningBlockers;
}) {
  const byKey = new Map(gigs.map((gig) => [gig.key, gig]));
  return (
    <section aria-labelledby="positioning-heading" className="mt-8 text-theme-text">
      <h2 id="positioning-heading" className="font-theme-heading text-lg font-semibold">Application positioning</h2>
      <p className="mt-1 text-sm text-theme-text-dim">
        Replies include rejections. Role family and seniority are estimated from posting titles. Pay bands use the upper advertised rate when available.
      </p>
      <h3 className="mt-4 font-semibold">Top three role families by reply rate</h3>
      {analytics.topRoleFamilies.length ? (
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm">
          {analytics.topRoleFamilies.map((bucket) => <li key={bucket.label}>
            <strong>{bucket.label}</strong>
            {" · "}{percent(bucket.responded, bucket.applied)} ({bucket.responded} of {bucket.applied} replied)
            {bucket.smallSample && <span className="text-theme-text-dim"> · Small sample</span>}
            <ApplicationList keys={bucket.applicationKeys} gigs={byKey} />
          </li>)}
        </ol>
      ) : <p className="mt-2 text-sm">No applications with a recognized role family in this range.</p>}
      {analytics.cohortSize > 0 && <div className="mt-5 grid gap-5">
        <Distribution label="By role family" buckets={analytics.dimensions.roleFamily} cohortSize={analytics.cohortSize} />
        <Distribution label="By seniority" buckets={analytics.dimensions.seniority} cohortSize={analytics.cohortSize} />
        <Distribution label="By pay band" buckets={analytics.dimensions.payBand} cohortSize={analytics.cohortSize} />
      </div>}
      <h3 className="mt-5 font-semibold">Top five recurring screening blockers</h3>
      <p className="mt-1 text-sm text-theme-text-dim">
        All time. Counts cover reusable required questions recorded as blocking on at least two distinct postings, including attempts that stopped before submission.
      </p>
      {blockers.length ? (
        <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm">
          {blockers.map(({ key, question, gigKeys, gap }) => <li key={key}>
            <strong>{question}</strong>
            <p>{gap}</p>
            <ApplicationList keys={gigKeys} gigs={byKey} />
          </li>)}
        </ol>
      ) : <p className="mt-2 text-sm">No recurring screening blockers recorded.</p>}
    </section>
  );
}
