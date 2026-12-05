import { recurringScreeningBlockers } from "@/lib/metrics/screening-blockers";
import { listNeedsAnswer } from "@/lib/store";
import { ApplicationDueConfigSchema } from "@/lib/config/schema";
import { readRawConfig } from "@/lib/config/save";
import { analyticsMinimum, withApplicationDimensions } from "@/lib/metrics/application-dimensions";
import { countFeedbackReasons, feedbackTexts } from "@/lib/metrics/feedback";
import { METRICS_DATE_RANGE_OPTIONS, type MetricsDateRange } from "@/lib/metrics/metrics-calc";
import { computeAssessmentAnalytics } from "@/lib/metrics/assessment-analytics";
import { listAssessmentHistory } from "@/lib/store/assessments";
import { readDailyConfig } from "@/lib/daily/settings";
import { MetricsClient } from "./metrics-client";
import { loadMetricsData } from "../metrics-data";

// gigradar-command-center epic, metrics-page story. Same force-dynamic
// reasoning as every other data-reading route in this app (the standalone
// scheduler process writes gigs/drafts with no Next.js request context, so
// this route must never cache stale throughput numbers).
export const dynamic = "force-dynamic";

export default function MetricsPage() {
  const { gigs, drafts, applications, history } = loadMetricsData();
  // Computed here (server-side, once) and passed down rather than
  // MetricsClient calling Date.now() itself during render -- a client
  // component calling Date.now() in its own render/useMemo produces a
  // DIFFERENT value on the server-rendered HTML vs. the client's
  // hydration pass, a real hydration-mismatch bug (React error #418,
  // caught live during this story's own verification). One shared value,
  // agreed on before the client ever runs, closes that class of bug for
  // this page.
  const now = Date.now();
  const reasonsByRange = Object.fromEntries(METRICS_DATE_RANGE_OPTIONS.map(({ value }) => [
    value, countFeedbackReasons(feedbackTexts(gigs, applications, history, value, now)),
  ])) as Record<MetricsDateRange, ReturnType<typeof countFeedbackReasons>>;
  const config = readRawConfig();
  const dueRules = ApplicationDueConfigSchema.safeParse(config.applicationDue);
  const { assessmentPolicy, timezone } = readDailyConfig(config);
  const assessments = listAssessmentHistory({ policy: assessmentPolicy, timezone });
  const assessmentsByRange = Object.fromEntries(METRICS_DATE_RANGE_OPTIONS.map(({ value }) => [
    value, computeAssessmentAnalytics(assessments, value, now),
  ])) as Record<MetricsDateRange, ReturnType<typeof computeAssessmentAnalytics>>;
  return <MetricsClient
    gigs={gigs}
    drafts={drafts}
    applications={withApplicationDimensions(applications, gigs)}
    history={history}
    now={now}
    analyticsMinimum={analyticsMinimum(config)}
    reasonsByRange={reasonsByRange}
    assessmentsByRange={assessmentsByRange}
    ghostAfterDays={dueRules.data?.ghostAfterDays ?? 30}
    blockers={recurringScreeningBlockers(listNeedsAnswer())}
  />;
}
