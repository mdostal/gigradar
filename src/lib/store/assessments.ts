import { assessmentBriefing, type AssessmentDetails } from "../assessments/briefing.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

type AssessmentSource = "mail" | "tracker";

export function hasEarlyStage(gigKey: string | undefined, at: string, opts: DbOption): boolean {
  if (!gigKey) return false;
  const row = (opts.db ?? getDb()).prepare(`
    SELECT to_stage AS stage FROM application_stage_history
    WHERE gig_key = ? AND kind = 'stage' AND at <= ?
    ORDER BY at DESC, id DESC LIMIT 1
  `).get(gigKey, at);
  return row?.stage === "applied" || row?.stage === "viewed" || row?.stage === "assessment";
}

export function saveAssessmentRequest(request: {
  source: AssessmentSource;
  key: string;
  gigKey?: string;
  title?: string;
  company?: string;
  evidence: string;
  observedAt: string;
  details: AssessmentDetails;
}, opts: DbOption = {}): void {
  (opts.db ?? getDb()).prepare(`
    INSERT INTO assessment_requests (source, request_key, gig_key, title, company, evidence, observed_at, details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source, request_key) DO UPDATE SET
      gig_key = coalesce(excluded.gig_key, assessment_requests.gig_key),
      evidence = excluded.evidence, observed_at = excluded.observed_at, details = excluded.details
    WHERE (excluded.observed_at, excluded.evidence) >= (assessment_requests.observed_at, assessment_requests.evidence)
      AND (excluded.details <> assessment_requests.details OR excluded.evidence <> assessment_requests.evidence
        OR (assessment_requests.gig_key IS NULL AND excluded.gig_key IS NOT NULL))
  `).run(request.source, request.key, request.gigKey ?? null, request.title ?? null,
    request.company ?? null, request.evidence,
    request.observedAt, JSON.stringify(request.details));
}

export function listAssessmentRequests(opts: DbOption) {
  const rows = (opts.db ?? getDb()).prepare(`
    SELECT source, request_key AS key, evidence, observed_at AS observedAt, details,
      a.gig_key AS gigKey, coalesce(g.title, a.title) AS title, coalesce(g.company, a.company) AS company, g.status, app.stage
    FROM assessment_requests a
    LEFT JOIN gigs g ON g.key = a.gig_key
    LEFT JOIN applications app ON app.gig_key = a.gig_key
  `).all() as unknown as {
    source: AssessmentSource; key: string; evidence: string; observedAt: string; details: string;
    gigKey: string | null; title: string | null; company: string | null;
    stage: import("./application-stages.js").ApplicationStage | null; status: string | null;
  }[];
  return rows.map(({ details, ...row }) => ({
    ...row,
    briefing: assessmentBriefing(JSON.parse(details) as AssessmentDetails),
  }));
}
