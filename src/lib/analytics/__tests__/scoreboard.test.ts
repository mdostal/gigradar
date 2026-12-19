import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { upsertApplicationCohort } from "../../store/application-cohorts.js";
import {
  classifyPlatformFamily,
  classifyRoleTrack,
  getAnalyticsScoreboard,
} from "../scoreboard.js";

function seedGigAndApp(
  db: DatabaseSync,
  opts: {
    key: string;
    sourceId?: string;
    title: string;
    company?: string;
    url?: string;
    channel: string;
    submittedAt: string;
    stage?: string;
    dateKnown?: number;
    resumeUsed?: string | null;
    tailoredResumeId?: number | null;
    unavailableSince?: string | null;
    reappearedAt?: string | null;
  },
): void {
  const sourceId = opts.sourceId ?? "linkedin-feed";
  const externalId = opts.key;
  const now = opts.submittedAt;
  db.prepare(
    `INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen, unavailable_since, reappeared_at)
     VALUES (?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?, ?)`,
  ).run(
    opts.key,
    sourceId,
    externalId,
    opts.title,
    opts.company ?? "Acme Corp",
    opts.url ?? `https://example.com/jobs/${externalId}`,
    now,
    now,
    opts.unavailableSince ?? null,
    opts.reappearedAt ?? null,
  );

  db.prepare(
    `INSERT INTO applications (gig_key, channel, resume_used, submitted_at, stage, date_known, tailored_resume_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.key,
    opts.channel,
    opts.resumeUsed ?? null,
    opts.submittedAt,
    opts.stage ?? "applied",
    opts.dateKnown ?? 1,
    opts.tailoredResumeId ?? null,
  );
}

describe("analytics scoreboard classifiers", () => {
  it("classifies platform families deterministically", () => {
    expect(classifyPlatformFamily({ channel: "linkedin-easy-apply" })).toBe("LinkedIn");
    expect(classifyPlatformFamily({ channel: "greenhouse" })).toBe("Direct ATS");
    expect(classifyPlatformFamily({ channel: "ashby" })).toBe("Direct ATS");
    expect(classifyPlatformFamily({ channel: "wellfound" })).toBe("Wellfound");
    expect(classifyPlatformFamily({ sourceId: "gofractional" })).toBe("Fractional Boards");
    expect(classifyPlatformFamily({ channel: "applyblast-relayed" })).toBe("ApplyBlast/Relayed");
    expect(classifyPlatformFamily({ channel: "unknown", url: "https://example.com/jobs/1" })).toBe("Other");
  });

  it("classifies role tracks deterministically", () => {
    expect(classifyRoleTrack("Fractional CTO")).toBe("Exec CTO/VP/Head");
    expect(classifyRoleTrack("VP of Engineering")).toBe("Exec CTO/VP/Head");
    expect(classifyRoleTrack("Forward Deployed AI Engineer")).toBe("FDE / Solutions Arch");
    expect(classifyRoleTrack("Principal Solutions Architect")).toBe("FDE / Solutions Arch");
    expect(classifyRoleTrack("Director of Engineering")).toBe("Director / EM / Lead");
    expect(classifyRoleTrack("Principal Software Architect")).toBe("Principal / Staff / Arch");
    expect(classifyRoleTrack("Staff AI Engineer")).toBe("Principal / Staff / Arch");
    expect(classifyRoleTrack("Senior AI / ML Engineer")).toBe("AI / ML Eng");
    expect(classifyRoleTrack("Senior Full Stack Engineer")).toBe("Senior / Other");
  });
});

describe("getAnalyticsScoreboard", () => {
  const temp = useTempDb("analytics-scoreboard");
  const createTestDb = () => temp.db();

  it("aggregates monthly and daily time series, keeps undated rows separate, and overlays estimated cohorts", () => {
    const db = createTestDb();
    const now = "2026-12-16T18:00:00.000Z";

    seedGigAndApp(db, {
      key: "li:1",
      title: "VP Engineering",
      channel: "linkedin-easy-apply",
      submittedAt: "2026-11-15T12:00:00.000Z",
      stage: "rejected",
    });
    seedGigAndApp(db, {
      key: "gh:2",
      sourceId: "greenhouse",
      title: "Solutions Architect",
      channel: "greenhouse",
      submittedAt: "2026-12-10T12:00:00.000Z",
      stage: "screen",
    });
    seedGigAndApp(db, {
      key: "wf:3",
      sourceId: "wellfound",
      title: "AI Engineer",
      channel: "wellfound",
      submittedAt: "2026-12-15T12:00:00.000Z",
      stage: "applied",
    });
    seedGigAndApp(db, {
      key: "li:4",
      title: "CTO",
      channel: "linkedin-easy-apply",
      submittedAt: "2026-12-01T00:00:00.000Z",
      dateKnown: 0,
      stage: "applied",
    });

    upsertApplicationCohort(
      {
        cohortKey: "applyblast-2026-08",
        label: "ApplyBlast Aug 2026",
        platform: "applyblast",
        startDate: "2026-08-12",
        endDate: "2026-09-01",
        verifiedRelayedCount: 19,
        estimatedMin: 800,
        estimatedMax: 1000,
        evidenceNotes: "19 relayed employer replies",
      },
      { db, now },
    );

    const board = getAnalyticsScoreboard({ db, now, windowDays: 14, includeEstimatedCohorts: true });

    expect(board.kpis.verifiedApplications).toBe(4);
    expect(board.kpis.datedApplications).toBe(3);
    expect(board.kpis.undatedApplications).toBe(1);
    expect(board.timeSeries.undatedCount).toBe(1);
    expect(board.timeSeries.monthly).toHaveLength(2);
    expect(board.timeSeries.monthly[0]).toMatchObject({
      period: "2026-11",
      total: 1,
      byPlatform: { LinkedIn: 1 },
    });
    expect(board.timeSeries.monthly[1]).toMatchObject({
      period: "2026-12",
      total: 2,
      byPlatform: { "Direct ATS": 1, Wellfound: 1 },
    });
    expect(board.timeSeries.daily).toHaveLength(14);
    expect(board.timeSeries.daily.find((d) => d.period === "2026-12-15")?.byPlatform.Wellfound).toBe(1);

    // Estimated cohorts stay strictly separate from verified counts
    expect(board.estimatedCohorts.included).toBe(true);
    expect(board.estimatedCohorts.cohorts).toHaveLength(1);
    expect(board.estimatedCohorts.verifiedRelayedTotal).toBe(19);
    expect(board.estimatedCohorts.estimatedMinTotal).toBe(800);
    expect(board.estimatedCohorts.estimatedMaxTotal).toBe(1000);

    const withoutCohorts = getAnalyticsScoreboard({ db, now, includeEstimatedCohorts: false });
    expect(withoutCohorts.estimatedCohorts.included).toBe(false);
    expect(withoutCohorts.estimatedCohorts.cohorts).toHaveLength(0);
  });

  it("applies the 10-day response-lag maturity window so fresh apps are in-flight, not silent failures", () => {
    const db = createTestDb();
    const now = "2026-12-16T18:00:00.000Z";

    // 2 days old, still applied -> in_flight, NOT silentExpired
    seedGigAndApp(db, {
      key: "li:fresh",
      title: "Principal AI Engineer",
      channel: "linkedin-easy-apply",
      submittedAt: "2026-12-14T18:00:00.000Z",
      stage: "applied",
      resumeUsed: "principal-ai.pdf",
    });

    // 15 days old, still applied -> mature, silentExpired
    seedGigAndApp(db, {
      key: "li:mature-silent",
      title: "Principal AI Engineer",
      channel: "linkedin-easy-apply",
      submittedAt: "2026-12-01T18:00:00.000Z",
      stage: "applied",
      resumeUsed: "principal-ai.pdf",
    });

    // 20 days old, reached screen -> mature, positiveStage
    seedGigAndApp(db, {
      key: "gh:mature-win",
      sourceId: "greenhouse",
      title: "Solutions Architect",
      channel: "greenhouse",
      submittedAt: "2026-11-26T18:00:00.000Z",
      stage: "screen",
      resumeUsed: "fde-sa.pdf",
      tailoredResumeId: 7,
    });

    const board = getAnalyticsScoreboard({ db, now, maturityDays: 10 });

    expect(board.kpis.verifiedApplications).toBe(3);
    expect(board.kpis.matureApplications).toBe(2);
    expect(board.kpis.inFlightApplications).toBe(1);
    expect(board.kpis.silentExpiredCount).toBe(1);
    expect(board.kpis.positiveStageCount).toBe(1);
    // silentExpiredRate uses matureApplications (1 / 2 = 0.5), not total (3)
    expect(board.kpis.silentExpiredRate).toBe(0.5);

    const principalResume = board.attribution.byResume?.find((b) => b.key === "principal-ai.pdf");
    expect(principalResume).toMatchObject({
      n: 2,
      matureN: 1,
      inFlight: 1,
      silentExpired: 1,
      silentExpiredRate: 1,
    });

    const tailoredBucket = board.attribution.byTailoring?.find((b) => b.key === "Tailored");
    expect(tailoredBucket).toMatchObject({ n: 1, positiveStage: 1, positiveRate: 1 });
  });

  it("detects channel mix concentration drift and stalled queued channels", () => {
    const db = createTestDb();
    const now = "2026-12-16T18:00:00.000Z";

    // Baseline (10-20d ago): balanced LinkedIn + Direct ATS
    for (let i = 0; i < 4; i++) {
      seedGigAndApp(db, {
        key: `base:gh:${i}`,
        sourceId: "greenhouse",
        title: "Solutions Architect",
        channel: "greenhouse",
        submittedAt: `2026-12-0${i + 1}T12:00:00.000Z`,
      });
    }
    // Recent (last 7d): 6 LinkedIn, 0 Direct ATS, 0 Wellfound
    for (let i = 0; i < 6; i++) {
      seedGigAndApp(db, {
        key: `rec:li:${i}`,
        title: "Fractional CTO",
        channel: "linkedin-easy-apply",
        submittedAt: `2026-12-1${i + 1}T12:00:00.000Z`,
      });
    }

    // Queue items waiting on Direct ATS & Wellfound
    db.prepare(
      `INSERT INTO apply_queue (gig_key, platform, url, company, role, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
    ).run("q:gh:1", "greenhouse", "https://boards.greenhouse.io/acme/jobs/1", "Acme", "SA", now, now);
    db.prepare(
      `INSERT INTO apply_queue (gig_key, platform, url, company, role, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`,
    ).run("q:wf:1", "wellfound", "https://wellfound.com/jobs/1", "Beta", "AI Eng", now, now);

    const board = getAnalyticsScoreboard({ db, now });

    expect(board.channelMixDrift.recent.total).toBe(6);
    expect(board.channelMixDrift.recent.shareByPlatform.LinkedIn).toBe(1);
    expect(board.channelMixDrift.queuedByPlatform["Direct ATS"]).toBe(1);
    expect(board.channelMixDrift.queuedByPlatform.Wellfound).toBe(1);

    const codes = board.channelMixDrift.alerts.map((a) => `${a.code}:${a.platformFamily}`);
    expect(codes).toContain("single_channel_concentration:LinkedIn");
    expect(codes).toContain("queued_channel_stalled:Direct ATS");
    expect(codes).toContain("queued_channel_stalled:Wellfound");
  });

  it("emits deterministic diagnostic recommendations for missing attribution, role-track gaps, and pulled listings", () => {
    const db = createTestDb();
    const now = "2026-12-16T18:00:00.000Z";

    // 5 mature Exec CTO apps with 0 positive outcomes, no resume_used, 2 pulled
    for (let i = 0; i < 5; i++) {
      seedGigAndApp(db, {
        key: `cto:${i}`,
        title: "Fractional CTO",
        channel: "linkedin-easy-apply",
        submittedAt: `2026-11-2${i + 1}T12:00:00.000Z`,
        stage: "applied",
        resumeUsed: null,
        unavailableSince: i < 2 ? "2026-12-01T00:00:00.000Z" : null,
      });
    }
    // 2 FDE apps with 1 interview
    seedGigAndApp(db, {
      key: "fde:1",
      title: "Forward Deployed Engineer",
      channel: "greenhouse",
      submittedAt: "2026-11-25T12:00:00.000Z",
      stage: "interview",
      resumeUsed: null,
    });
    seedGigAndApp(db, {
      key: "fde:2",
      title: "Solutions Architect",
      channel: "greenhouse",
      submittedAt: "2026-11-26T12:00:00.000Z",
      stage: "applied",
      resumeUsed: null,
    });

    const board = getAnalyticsScoreboard({ db, now });
    const ids = board.diagnostics.map((d) => d.id);

    expect(ids).toContain("missing_resume_attribution");
    expect(ids).toContain("zero_tailored_resumes");
    expect(ids).toContain("role_track_conversion_gap");
    expect(ids).toContain("high_repost_or_pulled_exposure");

    const fdeTrack = board.attribution.byRoleTrack?.find((t) => t.key === "FDE / Solutions Arch");
    const ctoTrack = board.attribution.byRoleTrack?.find((t) => t.key === "Exec CTO/VP/Head");
    expect(fdeTrack?.trackStatus).toBe("winning");
    expect(ctoTrack?.trackStatus).toBe("over_invested_zero_yield");
  });

  it("supports groupBy filtering for compact responses", () => {
    const db = createTestDb();
    const board = getAnalyticsScoreboard({ db, groupBy: "resume" });
    expect(board.attribution.byResume).toBeDefined();
    expect(board.attribution.byTailoring).toBeDefined();
    expect(board.attribution.byChannel).toBeUndefined();
    expect(board.attribution.byRoleTrack).toBeUndefined();
  });
});
