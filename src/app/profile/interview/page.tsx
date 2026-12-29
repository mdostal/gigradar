import { listCareerInterviews } from "@/lib/career-graph/live-interview";
import { InterviewClient } from "./interview-client";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

// Single-user local app, no CDN — see src/app/page.tsx's header comment.
export const dynamic = "force-dynamic";

/**
 * PANT-2179: the adaptive career interview in the browser. A Server
 * Component only to list interviews that can be resumed; every turn is a
 * client-driven Server Action (actions.ts) over the same engine the MCP
 * interview tools use.
 */
export default function InterviewPage() {
  const resumable = [...listCareerInterviews({ status: "active" }), ...listCareerInterviews({ status: "paused" })].map(
    ({ session, pendingProposals }) => ({
      id: session.id,
      topic: session.topic,
      status: session.status,
      depthProfile: session.depthProfile,
      pendingProposals,
    }),
  );
  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-3xl p-6">
        <h1 className="text-2xl font-semibold">Career interview</h1>
        <p className="my-2 text-sm opacity-75">
          Answer by typing, push-to-talk, or pasting a voice memo transcript. Your answers are kept as your own words on
          what they are about. Anything new the interview adds to your career graph, such as a course, project or link you
          name, waits below until you confirm it.
        </p>
        <InterviewClient resumable={resumable} />
      </main>
    </>
  );
}
