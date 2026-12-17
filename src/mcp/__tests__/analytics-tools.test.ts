import { describe, expect, it } from "vitest";
import { getDb } from "../../lib/store/db.js";
import { upsertApplicationCohort } from "../../lib/store/application-cohorts.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

describe("analytics MCP tool (get_analytics_scoreboard)", () => {
  it("returns structured scoreboard JSON with KPIs, time series, cohorts, drift, attribution, and diagnostics", async () => {
    const db = getDb();
    const now = new Date().toISOString();

    db.prepare(
      `INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen)
       VALUES ('gh:mcp-1', 'greenhouse', 'mcp-1', 'Solutions Architect', 'Acme', 'https://boards.greenhouse.io/acme/jobs/1', 'applied', ?, ?)`,
    ).run(now, now);
    db.prepare(
      `INSERT INTO applications (gig_key, channel, resume_used, submitted_at, stage, date_known)
       VALUES ('gh:mcp-1', 'greenhouse', 'sa-base.pdf', ?, 'applied', 1)`,
    ).run(now);

    upsertApplicationCohort(
      {
        cohortKey: "applyblast-test",
        label: "ApplyBlast Test",
        platform: "applyblast",
        startDate: "2026-08-12",
        endDate: "2026-09-01",
        verifiedRelayedCount: 5,
        estimatedMin: 100,
        estimatedMax: 200,
      },
      { db },
    );

    const result = await callTool("get_analytics_scoreboard", {
      windowDays: 14,
      includeEstimatedCohorts: true,
      groupBy: "all",
    });

    const data = parseJsonResult(result) as {
      windowDays: number;
      maturityDays: number;
      kpis: { verifiedApplications: number; inFlightApplications: number; silentExpiredCount: number };
      timeSeries: { daily: unknown[]; monthly: unknown[] };
      estimatedCohorts: { included: boolean; estimatedMinTotal: number; estimatedMaxTotal: number };
      attribution: { byChannel?: unknown[]; byResume?: unknown[]; byRoleTrack?: unknown[] };
      diagnostics: unknown[];
    };

    expect(data.windowDays).toBe(14);
    expect(data.maturityDays).toBe(10);
    expect(data.kpis.verifiedApplications).toBe(1);
    expect(data.kpis.inFlightApplications).toBe(1);
    expect(data.kpis.silentExpiredCount).toBe(0);
    expect(data.timeSeries.daily).toHaveLength(14);
    expect(data.estimatedCohorts.included).toBe(true);
    expect(data.estimatedCohorts.estimatedMinTotal).toBe(100);
    expect(data.estimatedCohorts.estimatedMaxTotal).toBe(200);
    expect(data.attribution.byChannel).toBeDefined();
    expect(data.attribution.byResume).toBeDefined();
    expect(data.attribution.byRoleTrack).toBeDefined();
    expect(Array.isArray(data.diagnostics)).toBe(true);
  });
});
