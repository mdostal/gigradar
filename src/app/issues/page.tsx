import { SessionAlerts } from "../session-alerts";
import { listIssues } from "@/lib/notify/issues";
import { listCardeaQuestions } from "@/lib/store/cardea-events";
import { CardeaQuestions } from "./cardea-questions";
import { listUrgentAlerts } from "@/lib/store/urgent-alerts";
import { UrgentAlerts } from "./urgent-alerts";
import { IssuesClient } from "./issues-client";
import { captureEligibleSourceIds } from "./capture-eligible";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

export default function IssuesPage() {
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-4xl space-y-5 p-6">
        <h1 className="font-theme-heading text-2xl">Issues</h1>
        <SessionAlerts />
        <UrgentAlerts pending={listUrgentAlerts({ status: "pending", limit: 50 })} recent={listUrgentAlerts({ limit: 30 })} />
        <CardeaQuestions questions={listCardeaQuestions({ open: true })} />
        <IssuesClient open={listIssues({ open: true })} resolved={listIssues({ open: false })}
          captureEligibleSourceIds={captureEligibleSourceIds()} />
      </main>
    </>
  );
}
