import { WeeklyReviewToday } from "../weekly-review";
import { BoardSyncStatus } from "../board-sync-status";
import { listInboxFollowups, listInboxLeads, listInboxOutcomes } from "@/lib/store/inbox-followups";
import Link from "next/link";
import { readRawConfig } from "@/lib/config/save";
import { InterviewActions } from "./interview-actions";
import { readDailyConfig } from "@/lib/daily/settings";
import { TodayClient } from "./today-client";
import { extractRankBucketLabels, loadDashboardData, resolveHideOutOfBandDefault, resolvePrimaryGroupId } from "../dashboard-data";

// gigradar-command-center epic, daily-shortlist-page story. Same
// force-dynamic reasoning as "/"'s own page.tsx (the standalone scheduler
// process writes gigs/drafts with no Next.js request context, so this
// route must never cache) and the same loadDashboardData() data source --
// /today is a different VIEW of the same real gig data, never a second
// data model.
export const dynamic = "force-dynamic";

export default function TodayPage() {
  const { gigs, engagementProfiles, draftedGigKeys, prepByGigKey } = loadDashboardData();
  const rawConfig = readRawConfig();
  // rate-band-match-quality epic: real, owner-tunable per-group setting
  // (the primary group's own, same anchoring convention every other
  // unscoped-route default already uses), never a hardcoded true/false.
  const hideOutOfBandDefault = resolveHideOutOfBandDefault(rawConfig);
  // rank-buckets epic: the primary group's own real bucket labels -- [] when not configured, same convention.
  const rankBucketLabels = extractRankBucketLabels(rawConfig);
  // rank-buckets epic, grill-pass fix: the real, config-order primary group's id, resolved server-side -- see resolvePrimaryGroupId()'s own header comment.
  const rankBucketGroupId = resolvePrimaryGroupId(rawConfig);

  // PANT-1910: each line of work has its own Today page (top 10, actions, done since yesterday).
  const lines = readDailyConfig(rawConfig).lines;

  return (
    <>
      {lines.length > 0 && (
        <nav aria-label="Today, per line of work" className="mx-auto flex max-w-[88rem] flex-wrap items-center gap-2 px-6 pt-6 text-sm">
          <span className="text-brand-text-dim">Top 10 and your actions:</span>
          {lines.map((line) => (
            <Link
              key={line.id}
              href={`/${encodeURIComponent(line.id)}/today`}
              className="rounded border border-brand-border px-3 py-1 hover:bg-brand-surface"
            >
              {line.label}
            </Link>
          ))}
        </nav>
      )}
      <div className="mx-auto max-w-[88rem] px-6">
        <BoardSyncStatus staleOnly />
        <WeeklyReviewToday />
      </div>
    <TodayClient
      interviewActions={<InterviewActions />}
      gigs={gigs}
      inboxFollowups={listInboxFollowups(gigs)}
      inboxMailOutcomes={listInboxOutcomes()}
      inboxLeads={listInboxLeads()}
      draftedGigKeys={draftedGigKeys}
      initialPrepByGigKey={prepByGigKey}
      engagementProfiles={engagementProfiles}
      hideOutOfBandDefault={hideOutOfBandDefault}
      rankBucketLabels={rankBucketLabels}
      rankBucketGroupId={rankBucketGroupId}
    />
    </>
  );
}
