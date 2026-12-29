import { SessionAlerts } from "../session-alerts";
import { listIssues } from "@/lib/notify/issues";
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
        <IssuesClient open={listIssues({ open: true })} resolved={listIssues({ open: false })}
          captureEligibleSourceIds={captureEligibleSourceIds()} />
      </main>
    </>
  );
}
