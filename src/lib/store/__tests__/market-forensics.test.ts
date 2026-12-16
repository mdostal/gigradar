import { describe, expect, it } from "vitest";
import { openIsolatedDb } from "../db.js";
import {
  classifyEntityKind,
  ensureMarketForensicsSchema,
  getMarketForensicsReport,
  isNoiseCompany,
  isPlaceholderTitle,
  listRepostChains,
  listScamIncidents,
  rebuildRepostChains,
  recordScamIncident,
  toMarkdownReport,
} from "../market-forensics.js";
import { recordApplication, setApplicationStage } from "../applications.js";
import type { ApplicationStage } from "../application-stages.js";

function seedApp(
  db: ReturnType<typeof openIsolatedDb>,
  gigKey: string,
  channel: string,
  submittedAt: string,
  stage: ApplicationStage,
) {
  recordApplication(
    { gigKey, channel, submittedAt, resumeUsed: null, answersUsed: null, confirmation: null },
    { db },
  );
  if (stage !== "applied") {
    setApplicationStage(gigKey, stage, { source: "manual", at: submittedAt }, { db });
  }
}

function seedGig(
  db: ReturnType<typeof openIsolatedDb>,
  row: {
    key: string;
    sourceId: string;
    externalId: string;
    title: string;
    company: string | null;
    url: string;
    status?: string;
    outcomeReason?: string | null;
    firstSeen: string;
    lastSeen: string;
    unavailableSince?: string | null;
    reappearedAt?: string | null;
  },
) {
  db.prepare(
    `INSERT INTO gigs (
      key, source_id, external_id, title, company, url, status, outcome_reason,
      first_seen, last_seen, unavailable_since, reappeared_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.key,
    row.sourceId,
    row.externalId,
    row.title,
    row.company,
    row.url,
    row.status ?? "new",
    row.outcomeReason ?? null,
    row.firstSeen,
    row.lastSeen,
    row.unavailableSince ?? null,
    row.reappearedAt ?? null,
  );
}

describe("market forensics store", () => {
  it("creates repost_chains, repost_chain_members, and scam_incidents idempotently", () => {
    const db = openIsolatedDb(":memory:");
    try {
      ensureMarketForensicsSchema(db); // idempotent second call
      const tables = (
        db
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('repost_chains', 'repost_chain_members', 'scam_incidents')`,
          )
          .all() as Array<{ name: string }>
      )
        .map((r) => r.name)
        .sort();
      expect(tables).toEqual(["repost_chain_members", "repost_chains", "scam_incidents"]);
    } finally {
      db.close();
    }
  });

  it("classifies platform harvesters, aggregators, staffing agencies, and employers accurately", () => {
    // Platform harvesters
    expect(classifyEntityKind("micro1")).toBe("platform_harvester");
    expect(classifyEntityKind("Mercor AI")).toBe("platform_harvester");
    expect(classifyEntityKind("Begun")).toBe("platform_harvester");
    expect(classifyEntityKind("Ethos")).toBe("platform_harvester");
    expect(classifyEntityKind("Jobgether")).toBe("platform_harvester");
    expect(classifyEntityKind("Crewlia")).toBe("platform_harvester");
    expect(classifyEntityKind("Alignerr")).toBe("platform_harvester");
    expect(classifyEntityKind("Mindrift")).toBe("platform_harvester");
    expect(classifyEntityKind("Outlier")).toBe("platform_harvester");
    expect(classifyEntityKind("Crossing Hurdles")).toBe("platform_harvester");
    expect(classifyEntityKind("Turing")).toBe("platform_harvester");
    expect(classifyEntityKind("Toptal")).toBe("platform_harvester");
    expect(classifyEntityKind("Braintrust")).toBe("platform_harvester");
    expect(classifyEntityKind("Scale AI")).toBe("platform_harvester");
    expect(classifyEntityKind("DataAnnotation")).toBe("platform_harvester");

    // Aggregators
    expect(classifyEntityKind("TheLadders")).toBe("aggregator");
    expect(classifyEntityKind("Ladders")).toBe("aggregator");
    expect(classifyEntityKind("FractionalJobs")).toBe("aggregator");
    expect(classifyEntityKind("Fractionus")).toBe("aggregator");
    expect(classifyEntityKind("GoFractional")).toBe("aggregator");
    expect(classifyEntityKind("Indeed")).toBe("aggregator");
    expect(classifyEntityKind("ZipRecruiter")).toBe("aggregator");
    expect(classifyEntityKind("Talent.com")).toBe("aggregator");

    // Staffing agencies
    expect(classifyEntityKind("CyberCoders")).toBe("staffing_agency");
    expect(classifyEntityKind("FutureTech")).toBe("staffing_agency");
    expect(classifyEntityKind("Harnham")).toBe("staffing_agency");
    expect(classifyEntityKind("Jobot")).toBe("staffing_agency");
    expect(classifyEntityKind("Eliassen Group")).toBe("staffing_agency");
    expect(classifyEntityKind("Robert Half")).toBe("staffing_agency");
    expect(classifyEntityKind("Korn Ferry")).toBe("staffing_agency");
    expect(classifyEntityKind("Xoriant")).toBe("staffing_agency");
    expect(classifyEntityKind("Randstad Digital")).toBe("staffing_agency");
    expect(classifyEntityKind("Insight Global")).toBe("staffing_agency");
    expect(classifyEntityKind("TEK Systems")).toBe("staffing_agency");
    expect(classifyEntityKind("TEKsystems")).toBe("staffing_agency");
    expect(classifyEntityKind("Acceler8 Talent")).toBe("staffing_agency");
    expect(classifyEntityKind("Method Recruitment")).toBe("staffing_agency");
    expect(classifyEntityKind("HireVentra")).toBe("staffing_agency");

    // Regular employers (including boundary false-positive traps)
    expect(classifyEntityKind("Stripe")).toBe("employer");
    expect(classifyEntityKind("Manufacturing Corp")).toBe("employer"); // must NOT match 'turing'
    expect(classifyEntityKind("Acme Methods LLC")).toBe("employer"); // must NOT match 'ethos'
    expect(classifyEntityKind(null)).toBe("employer");
  });

  it("filters noise companies and placeholder titles", () => {
    expect(isNoiseCompany("United States")).toBe(true);
    expect(isNoiseCompany("Ladders Premium Locked")).toBe(true);
    expect(isNoiseCompany("unknown")).toBe(true);
    expect(isNoiseCompany("Acme Robotics")).toBe(false);

    expect(isPlaceholderTitle("(title not shown in tracker)")).toBe(true);
    expect(isPlaceholderTitle("Title not shown")).toBe(true);
    expect(isPlaceholderTitle("Untitled")).toBe(true);
    expect(isPlaceholderTitle("Staff Platform Engineer")).toBe(false);
  });

  it("rebuilds cross-ID repost chains in analytics-only mode, preserves notes and manual members", () => {
    const db = openIsolatedDb(":memory:");
    try {
      // Multi-URL employer repost (3 distinct URLs over 20 days -> avg 10 days between reposts)
      seedGig(db, {
        key: "linkedin:1001",
        sourceId: "linkedin",
        externalId: "1001",
        title: "Staff Platform Engineer (Remote - US)",
        company: "Northwind Corp.",
        url: "https://linkedin.com/jobs/view/1001",
        firstSeen: "2026-10-01T00:00:00.000Z",
        lastSeen: "2026-10-05T00:00:00.000Z",
        unavailableSince: "2026-10-06T00:00:00.000Z",
      });
      seedGig(db, {
        key: "linkedin:1002",
        sourceId: "linkedin",
        externalId: "1002",
        title: "Staff Platform Engineer",
        company: "Northwind Inc",
        url: "https://linkedin.com/jobs/view/1002",
        firstSeen: "2026-10-11T00:00:00.000Z",
        lastSeen: "2026-10-15T00:00:00.000Z",
        unavailableSince: "2026-10-16T00:00:00.000Z",
        reappearedAt: "2026-10-18T00:00:00.000Z",
      });
      seedGig(db, {
        key: "greenhouse:1003",
        sourceId: "greenhouse",
        externalId: "1003",
        title: "Staff Platform Engineer - Remote",
        company: "Northwind",
        url: "https://boards.greenhouse.io/northwind/jobs/1003",
        firstSeen: "2026-10-21T00:00:00.000Z",
        lastSeen: "2026-10-25T00:00:00.000Z",
      });

      // Single-URL platform harvester (still tracked because entity_kind = platform_harvester)
      seedGig(db, {
        key: "linkedin:2001",
        sourceId: "linkedin",
        externalId: "2001",
        title: "AI Architect",
        company: "micro1",
        url: "https://linkedin.com/jobs/view/2001",
        firstSeen: "2026-11-01T00:00:00.000Z",
        lastSeen: "2026-11-02T00:00:00.000Z",
      });

      // Single-URL normal employer (should NOT appear in repost_chains)
      seedGig(db, {
        key: "wellfound:3001",
        sourceId: "wellfound",
        externalId: "3001",
        title: "Principal Engineer",
        company: "CleanCo",
        url: "https://wellfound.com/jobs/3001",
        firstSeen: "2026-11-05T00:00:00.000Z",
        lastSeen: "2026-11-06T00:00:00.000Z",
      });

      // Noise company & placeholder title (ignored)
      seedGig(db, {
        key: "ladders:4001",
        sourceId: "ladders",
        externalId: "4001",
        title: "VP Engineering",
        company: "Ladders Premium Locked",
        url: "https://theladders.com/job/4001",
        firstSeen: "2026-11-01T00:00:00.000Z",
        lastSeen: "2026-11-01T00:00:00.000Z",
      });
      seedGig(db, {
        key: "tracker:4002",
        sourceId: "tracker",
        externalId: "4002",
        title: "(title not shown in tracker)",
        company: "Northwind",
        url: "https://tracker.example/4002",
        firstSeen: "2026-11-01T00:00:00.000Z",
        lastSeen: "2026-11-01T00:00:00.000Z",
      });

      // Record applications on two of the reposted listings
      seedApp(db, "linkedin:1001", "linkedin", "2026-10-02T00:00:00.000Z", "rejected");
      seedApp(db, "linkedin:1002", "linkedin", "2026-10-12T00:00:00.000Z", "applied");

      const firstRun = rebuildRepostChains({ db, now: "2026-11-10T00:00:00.000Z" });
      expect(firstRun.analyticsOnly).toBe(true);
      expect(firstRun.chainsUpserted).toBe(2);
      expect(firstRun.skippedNoiseCount).toBe(2);

      const chains = listRepostChains({ includeMembers: true }, { db });
      expect(chains).toHaveLength(2);

      const northwind = chains.find((c) => c.normCompany === "northwind")!;
      expect(northwind).toBeDefined();
      expect(northwind.chainKey).toBe("northwind::staff platform engineer");
      expect(northwind.entityKind).toBe("employer");
      expect(northwind.distinctUrlCount).toBe(3);
      expect(northwind.reappearedCount).toBe(1);
      expect(northwind.unavailableCount).toBe(2);
      expect(northwind.applicationsCount).toBe(2);
      expect(northwind.rejectionCount).toBe(1);
      expect(northwind.responseCount).toBe(1);
      expect(northwind.interviewCount).toBe(0);
      expect(northwind.daysSpan).toBe(24);
      expect(northwind.avgDaysBetweenReposts).toBe(10);
      expect(northwind.analyticsOnly).toBe(true);
      expect(northwind.members).toHaveLength(3);

      // Add a manual note and an email-imported member (gig_key IS NULL), then re-run rebuild
      db.prepare(`UPDATE repost_chains SET notes = ? WHERE chain_key = ?`).run(
        "Observed 4th repost via email alert",
        northwind.chainKey,
      );
      db.prepare(
        `INSERT INTO repost_chain_members (
          chain_key, gig_key, source_id, url, title, first_seen_at, evicted_reason
        ) VALUES (?, NULL, 'email', 'https://email.example/repost/999', 'Staff Platform Engineer', '2026-10-28T00:00:00.000Z', 'email_alert_duplicate')`,
      ).run(northwind.chainKey);

      rebuildRepostChains({ db, now: "2026-11-11T00:00:00.000Z" });

      const updated = listRepostChains({ company: "northwind", includeMembers: true }, { db });
      expect(updated).toHaveLength(1);
      expect(updated[0]!.notes).toBe("Observed 4th repost via email alert");
      expect(updated[0]!.distinctUrlCount).toBe(4);
      expect(updated[0]!.evictedDuplicateCount).toBe(1);
      expect(updated[0]!.analyticsOnly).toBe(true);
      expect(updated[0]!.members?.some((m) => m.gigKey === null && m.sourceId === "email")).toBe(
        true,
      );
    } finally {
      db.close();
    }
  });

  it("enforces analytics-only guarantee: repost chains never create apply blocks or mutate gig status", () => {
    const db = openIsolatedDb(":memory:");
    try {
      seedGig(db, {
        key: "linkedin:a1",
        sourceId: "linkedin",
        externalId: "a1",
        title: "Fractional CTO",
        company: "CyberCoders",
        url: "https://linkedin.com/jobs/view/a1",
        status: "new",
        firstSeen: "2026-10-01T00:00:00.000Z",
        lastSeen: "2026-10-02T00:00:00.000Z",
      });
      seedGig(db, {
        key: "linkedin:a2",
        sourceId: "linkedin",
        externalId: "a2",
        title: "Fractional CTO",
        company: "CyberCoders",
        url: "https://linkedin.com/jobs/view/a2",
        status: "new",
        firstSeen: "2026-10-10T00:00:00.000Z",
        lastSeen: "2026-10-11T00:00:00.000Z",
      });

      const res = rebuildRepostChains({ db });
      expect(res.analyticsOnly).toBe(true);

      // Both gigs remain completely untouched ('new') and chain is strictly analytics_only = 1
      const statuses = db
        .prepare(`SELECT key, status FROM gigs ORDER BY key`)
        .all() as Array<{ key: string; status: string }>;
      expect(statuses).toEqual([
        { key: "linkedin:a1", status: "new" },
        { key: "linkedin:a2", status: "new" },
      ]);

      const rawFlag = db
        .prepare(`SELECT analytics_only FROM repost_chains WHERE norm_company = 'cybercoders'`)
        .get() as { analytics_only: number };
      expect(rawFlag.analytics_only).toBe(1);
    } finally {
      db.close();
    }
  });

  it("computes ghosting comparison math, harvester funnels, scam CRUD, and markdown exports", () => {
    const db = openIsolatedDb(":memory:");
    try {
      // Cohort 1: Multi-URL reposted (2 apps: 1 silent, 1 expired) + Same-ID reappeared (2 apps: 1 silent, 1 rejected)
      seedGig(db, {
        key: "li:r1",
        sourceId: "linkedin",
        externalId: "r1",
        title: "VP Engineering",
        company: "GhostLoop Labs",
        url: "https://linkedin.com/jobs/view/r1",
        firstSeen: "2026-09-01T00:00:00.000Z",
        lastSeen: "2026-09-05T00:00:00.000Z",
        unavailableSince: "2026-09-06T00:00:00.000Z",
      });
      seedGig(db, {
        key: "li:r2",
        sourceId: "linkedin",
        externalId: "r2",
        title: "VP Engineering",
        company: "GhostLoop Labs",
        url: "https://linkedin.com/jobs/view/r2",
        firstSeen: "2026-09-15T00:00:00.000Z",
        lastSeen: "2026-09-20T00:00:00.000Z",
      });
      seedGig(db, {
        key: "li:re1",
        sourceId: "linkedin",
        externalId: "re1",
        title: "Head of AI",
        company: "Boomerang Co",
        url: "https://linkedin.com/jobs/view/re1",
        firstSeen: "2026-09-01T00:00:00.000Z",
        lastSeen: "2026-09-20T00:00:00.000Z",
        unavailableSince: "2026-09-10T00:00:00.000Z",
        reappearedAt: "2026-09-18T00:00:00.000Z",
      });
      seedGig(db, {
        key: "li:re2",
        sourceId: "linkedin",
        externalId: "re2",
        title: "Principal AI Architect",
        company: "Boomerang Co",
        url: "https://linkedin.com/jobs/view/re2",
        firstSeen: "2026-09-02T00:00:00.000Z",
        lastSeen: "2026-09-21T00:00:00.000Z",
        unavailableSince: "2026-09-11T00:00:00.000Z",
        reappearedAt: "2026-09-19T00:00:00.000Z",
      });

      // Cohort 2: Single-posting roles (2 apps: 1 advanced, 1 rejected)
      seedGig(db, {
        key: "wf:s1",
        sourceId: "wellfound",
        externalId: "s1",
        title: "CTO",
        company: "SolidStartup",
        url: "https://wellfound.com/jobs/s1",
        firstSeen: "2026-10-01T00:00:00.000Z",
        lastSeen: "2026-10-05T00:00:00.000Z",
      });
      seedGig(db, {
        key: "wf:s2",
        sourceId: "wellfound",
        externalId: "s2",
        title: "Staff Engineer",
        company: "Mercor",
        url: "https://mercor.com/jobs/s2",
        firstSeen: "2026-10-02T00:00:00.000Z",
        lastSeen: "2026-10-04T00:00:00.000Z",
      });

      seedApp(db, "li:r1", "linkedin", "2026-09-02T00:00:00.000Z", "applied");
      seedApp(db, "li:r2", "linkedin", "2026-09-16T00:00:00.000Z", "expired");
      seedApp(db, "li:re1", "linkedin", "2026-09-03T00:00:00.000Z", "ghosted");
      seedApp(db, "li:re2", "linkedin", "2026-09-04T00:00:00.000Z", "rejected");
      seedApp(db, "wf:s1", "wellfound", "2026-10-02T00:00:00.000Z", "interview");
      seedApp(db, "wf:s2", "mercor", "2026-10-03T00:00:00.000Z", "rejected");

      rebuildRepostChains({ db });

      // Scam incidents (idempotent upsert + funnel chains)
      const inc1 = recordScamIncident(
        {
          id: "inc-crewlia-micro1",
          occurredAt: "2026-10-15T12:00:00.000Z",
          category: "platform_harvest",
          entityName: "micro1",
          senderName: "Alex Recruiter",
          senderEmail: "alex@crewlia.example",
          platformFunnelSource: "Crewlia",
          platformFunnelTarget: "micro1",
          summary: "Cold outreach for named role redirected straight into micro1 AI video interview.",
          evidenceExcerpt: "Complete your 25-minute micro1 AI vetting interview to unlock client details.",
          sourceChannel: "email",
          verified: true,
        },
        { db },
      );
      expect(inc1.senderDomain).toBe("crewlia.example");

      // Idempotent update on same id
      const inc1Updated = recordScamIncident(
        {
          id: "inc-crewlia-micro1",
          occurredAt: "2026-10-15T12:00:00.000Z",
          category: "platform_harvest",
          entityName: "micro1",
          senderEmail: "alex@crewlia.example",
          platformFunnelSource: "Crewlia",
          platformFunnelTarget: "micro1",
          summary: "Cold outreach redirected straight into micro1 AI vetting farm.",
          sourceChannel: "email",
          verified: true,
        },
        { db },
      );
      expect(inc1Updated.summary).toContain("vetting farm");

      recordScamIncident(
        {
          occurredAt: "2026-10-18T12:00:00.000Z",
          category: "platform_harvest",
          entityName: "Mercor",
          platformFunnelSource: "Begun",
          platformFunnelTarget: "Mercor",
          summary: "Begun listing funneled directly into Mercor general talent pool.",
          sourceChannel: "board",
          verified: true,
        },
        { db },
      );
      recordScamIncident(
        {
          occurredAt: "2026-10-20T12:00:00.000Z",
          category: "pay_to_play",
          entityName: "Ladders",
          summary: "Requires paid subscription to view company name or apply.",
          sourceChannel: "board",
          verified: true,
        },
        { db },
      );

      expect(listScamIncidents({}, { db })).toHaveLength(3);
      expect(listScamIncidents({ category: "platform_harvest" }, { db })).toHaveLength(2);
      expect(listScamIncidents({ entityName: "mercor" }, { db })).toHaveLength(1);

      const report = getMarketForensicsReport({ db, now: "2026-11-01T00:00:00.000Z" });
      expect(report.analyticsOnly).toBe(true);
      expect(report.kpis.totalGigs).toBe(6);
      expect(report.kpis.unavailableCount).toBe(3);
      expect(report.kpis.unavailablePct).toBe(50);
      expect(report.kpis.reappearedCount).toBe(2);
      expect(report.kpis.reappearedPct).toBe(33.3);
      expect(report.kpis.multiUrlRoleCount).toBe(1);
      expect(report.kpis.totalScamIncidents).toBe(3);
      expect(report.kpis.platformHarvesterGigs).toBe(1);
      expect(report.kpis.platformHarvesterApps).toBe(1);

      // Ghosting cohort math
      expect(report.ghostingComparison.repostedOrReappeared).toEqual({
        total: 4,
        silent: 2,
        expired: 1,
        rejected: 1,
        advanced: 0,
        silentPct: 50,
        expiredPct: 25,
        rejectedPct: 25,
        advancedPct: 0,
        ghostedOrExpiredPct: 75,
      });
      expect(report.ghostingComparison.sameIdReappeared).toEqual({
        total: 2,
        silent: 1,
        expired: 0,
        rejected: 1,
        advanced: 0,
        silentPct: 50,
        expiredPct: 0,
        rejectedPct: 50,
        advancedPct: 0,
        ghostedOrExpiredPct: 50,
      });
      expect(report.ghostingComparison.singlePosting).toEqual({
        total: 2,
        silent: 0,
        expired: 0,
        rejected: 1,
        advanced: 1,
        silentPct: 0,
        expiredPct: 0,
        rejectedPct: 50,
        advancedPct: 50,
        ghostedOrExpiredPct: 0,
      });

      // Funnels & top reposters
      expect(report.topReposters[0]?.company).toBe("GhostLoop Labs");
      expect(report.topReposters[0]?.extraDuplicateUrls).toBe(1);
      expect(report.platformHarvesterFunnels.funnels.map((f) => `${f.source} -> ${f.target}`)).toEqual(
        expect.arrayContaining(["Crewlia -> micro1", "Begun -> Mercor"]),
      );

      // Named vs anonymized Markdown export
      const namedMd = toMarkdownReport(report, { anonymize: false });
      expect(namedMd).toContain("GhostLoop Labs");
      expect(namedMd).toContain("Crewlia -> micro1");
      expect(namedMd).toContain("crewlia.example");
      expect(namedMd).toContain("Analytics-Only (Non-Blocking)");

      const anonMd = toMarkdownReport(report, { anonymize: true });
      expect(anonMd).not.toContain("GhostLoop Labs");
      expect(anonMd).not.toContain("crewlia.example");
      expect(anonMd).toContain("Employer #1");
      expect(anonMd).toContain("Platform Harvester #1");
      expect(anonMd).toContain("75%");
    } finally {
      db.close();
    }
  });
});
