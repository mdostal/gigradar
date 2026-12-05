import { WeeklyReviews } from "./weekly-review";
import { Suspense } from "react";
import { SessionAlerts } from "./session-alerts";
import { BoardSyncStatus } from "./board-sync-status";
import { TrackerIntegrationPrompt } from "./tracker-integration-prompt";
import { registeredTrackerSourceIds } from "@/lib/trackers/register-all";
import { ApplicationDueList } from "./application-due-list";
import { readRawConfig } from "@/lib/config/save";
import { ApplicationDueConfigSchema, AssessmentPolicySchema, ProfileSchema, SourceConfigSchema } from "@/lib/config/schema";
import { listApplicationDue } from "@/lib/store/application-due";
import { listMailMoves } from "@/lib/store/mail-moves";
import { DashboardOverviewClient } from "./dashboard-overview-client";
import { loadDashboardData } from "./dashboard-data";
import { FiledReceiptsNotice, MailCoverageNotice } from "./mail-coverage-notice";
import { mailCoverage } from "@/lib/inbox/mailboxes";
import { listApplicationLedger, listDrafts } from "@/lib/store";

// Same force-dynamic reasoning as every other data-reading route in this
// app (the standalone scheduler process writes gigs/drafts with no
// Next.js request context, so this route must never cache stale data).
export const dynamic = "force-dynamic";

// dashboard-drafts-data-integrity epic, dashboard-overview-page story. The
// real Dashboard -- owner's own correction: "the table view IS NOT THE
// DASHBOARD -- that is our giglist or all gigs -- dashboard is a mix of
// metrics, charts, the last scan, etc." Depends on (and mounts) the two
// stories that cleared the ground for this: the sonar-sweep header
// (sonar-sweep-header-widget) and the giglist's relocation to /gigs
// (relocate-giglist-to-all-gigs). See dashboard-overview-client.tsx for
// the glance-tiles/Today/metrics-teaser composition itself.
export default async function HomePage({ searchParams }: {
  searchParams?: Promise<{ reviewWeek?: string | string[] }>;
} = {}) {
  const { reviewWeek } = await searchParams ?? {};
  // sonar-sweep-header-global-masthead story: SonarSweepHeader itself now
  // renders once, globally, from layout.tsx -- rendering it here too would
  // duplicate it on this exact route. `status`/`lastScanIso` are no longer
  // destructured since nothing on this page needs them anymore.
  const { gigs } = loadDashboardData();
  const drafts = listDrafts();
  const now = Date.now();
  const raw = readRawConfig();
  const rules = ApplicationDueConfigSchema.safeParse(raw?.applicationDue).data;
  const timezone = ProfileSchema.safeParse(raw?.profile).data?.timezone;

  const submissions = listApplicationLedger();
  const appliedSources = new Set(submissions.map(({ sourceId }) => sourceId));
  const trackedSources = new Set(registeredTrackerSourceIds());
  const configuredSources = SourceConfigSchema.array().safeParse(raw.sources).data ?? [];
  const trackerOffers = configuredSources.filter((source) => source.enabled && source.kind !== "gmail-digest" && source.kind !== "imap-mailbox" &&
    appliedSources.has(source.id) && !trackedSources.has(source.id));

  return (
    <main className="mx-auto max-w-[88rem] p-6">
      <Suspense fallback={null}><SessionAlerts /></Suspense>
      <DashboardOverviewClient gigs={gigs} drafts={drafts} submissions={submissions} now={now} />
      <MailCoverageNotice coverage={mailCoverage(configuredSources)} />
      <FiledReceiptsNotice moved={listMailMoves({ states: ["moved"] }).length} />
      <BoardSyncStatus />
      {trackerOffers.map(({ id }) => <TrackerIntegrationPrompt key={id} sourceId={id} showSource />)}
      <WeeklyReviews slot={typeof reviewWeek === "string" ? reviewWeek : undefined} />
      <ApplicationDueList items={listApplicationDue(rules, now, { policy: AssessmentPolicySchema.safeParse(raw?.assessmentPolicy).data, timezone })} now={now} timezone={timezone} />
    </main>
  );
}
