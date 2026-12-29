import { listApplyEvalRuns } from "@/lib/store";
import { EvalsClient } from "./evals-client";
import { buildSuiteViews } from "./evals-view";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

// PANT-1847: apply-quality eval scores. force-dynamic like every other
// data-reading route: the CLI (`npm run eval:apply -- --record`) writes runs
// from outside any Next.js request.
export const dynamic = "force-dynamic";

export default function EvalsPage() {
  const suites = buildSuiteViews(listApplyEvalRuns({ limit: 50 }));
  return (
    <>
      <RenderedProfileMarker />
      <EvalsClient suites={suites} />
    </>
  );
}
