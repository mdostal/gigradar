import { SessionAlerts } from "../session-alerts";
import { listIssues } from "@/lib/notify/issues";
import { listCardeaQuestions } from "@/lib/store/cardea-events";
import { CardeaQuestions } from "./cardea-questions";
import { listUrgentAlerts } from "@/lib/store/urgent-alerts";
import { UrgentAlerts } from "./urgent-alerts";
import { FocusedOutage, IssuesClient } from "./issues-client";
import { captureEligibleSourceIds } from "./capture-eligible";
import { outageFixes } from "./outage-fixes";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** `?source=…&channel=…` comes from a notification: that one issue, with its button, is shown first. */
export default async function IssuesPage({ searchParams }: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const query = (await searchParams) ?? {};
  const source = one(query.source);
  const channel = one(query.channel);
  const open = listIssues({ open: true });
  const fixes = outageFixes(open);
  const focused = source
    ? open.find((issue) => fixes[issue.id]?.sourceId === source && (!channel || fixes[issue.id]?.channel === channel))
    : undefined;
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-4xl space-y-5 p-6">
        <h1 className="font-theme-heading text-2xl">Issues</h1>
        {source && !focused && (
          <p role="status" className="rounded-xl border border-theme-ok-border bg-theme-ok-bg p-3 text-sm text-theme-ok-fg">
            ✓ No open problem with this one. There is nothing to do.
          </p>
        )}
        {focused && <FocusedOutage issue={focused} fix={fixes[focused.id]!} />}
        <SessionAlerts />
        <UrgentAlerts pending={listUrgentAlerts({ status: "pending", limit: 50 })} recent={listUrgentAlerts({ limit: 30 })} />
        <CardeaQuestions questions={listCardeaQuestions({ open: true })} />
        <IssuesClient open={open.filter((issue) => issue !== focused)} outageFixes={fixes} resolved={listIssues({ open: false })}
          captureEligibleSourceIds={captureEligibleSourceIds()} />
      </main>
    </>
  );
}
