import { countConsolidationProposals, episodeStats, listConsolidationProposals } from "@/lib/store/episodes";
import { ReviewClient } from "./review-client";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

// Single-user local app, no CDN — see src/app/page.tsx's header comment.
export const dynamic = "force-dynamic";

/**
 * PANT-2180: the sleep-time consolidation review queue. Candidates read out
 * of episodes (calls, debrief mails, commit summaries, notes) wait here with
 * the passage they rest on; approving one writes it to people, content or
 * the career graph, dismissing it writes nothing and keeps it from coming back.
 */
export default function ReviewPage() {
  const proposals = listConsolidationProposals({ status: "proposed" });
  const counts = countConsolidationProposals();
  const stats = episodeStats();
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-4xl p-6">
        <h1 className="text-2xl font-semibold">Review queue</h1>
        <p className="my-2 text-sm opacity-75">
          {stats.total} episodes on record ({stats.pending} not yet read). {counts.approved} candidates approved, {counts.dismissed}{" "}
          dismissed. Nothing below is in your memory until you approve it.
        </p>
        <ReviewClient initial={proposals} />
      </main>
    </>
  );
}
