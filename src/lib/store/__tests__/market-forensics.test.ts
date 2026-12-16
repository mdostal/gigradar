import { describe, expect, it } from "vitest";
import { openIsolatedDb } from "../db.js";
import {
  buildForensicsExport,
  classifyEntityKind,
  ensureMarketForensicsSchema,
  listEntityEvidence,
  getMarketForensicsReport,
  isNoiseCompany,
  isPlaceholderTitle,
  listRepostChains,
  listScamIncidents,
  rebuildRepostChains,
  recordEntityEvidence,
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

  it("computes the ghosting headline, harvester funnels, scam CRUD, and anonymized/named exports", () => {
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
      seedGig(db, {
        key: "wf:w1",
        sourceId: "wellfound",
        externalId: "w1",
        title: "Fractional CPO",
        company: "QuietCorp",
        url: "https://wellfound.com/jobs/w1",
        firstSeen: "2026-10-20T00:00:00.000Z",
        lastSeen: "2026-10-30T00:00:00.000Z",
      });

      seedApp(db, "li:r1", "linkedin", "2026-09-02T00:00:00.000Z", "applied");
      seedApp(db, "li:r2", "linkedin", "2026-09-16T00:00:00.000Z", "expired");
      seedApp(db, "li:re1", "linkedin", "2026-09-03T00:00:00.000Z", "ghosted");
      seedApp(db, "li:re2", "linkedin", "2026-09-04T00:00:00.000Z", "rejected");
      seedApp(db, "wf:s1", "wellfound", "2026-10-02T00:00:00.000Z", "interview");
      seedApp(db, "wf:s2", "mercor", "2026-10-03T00:00:00.000Z", "rejected");
      seedApp(db, "wf:w1", "wellfound", "2026-10-28T00:00:00.000Z", "withdrawn");

      rebuildRepostChains({ db });

      // Scam incidents (idempotent upsert + funnel chains)
      const inc1 = recordScamIncident(
        {
          id: "inc-crewlia-micro1",
          occurredAt: "2026-10-15T12:00:00.000Z",
          category: "platform_harvest",
          entityName: "micro1",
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
      // The subject is the company or the sender domain, never a person.
      expect(JSON.stringify(inc1)).not.toContain("alex");
      expect(JSON.stringify(db.prepare(`SELECT * FROM scam_incidents`).all())).not.toContain("alex");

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

      // Evidence: Mercor is backed by a stored receipt; micro1, Begun and
      // Crewlia carry the platform label only from the name list.
      recordEntityEvidence(
        {
          company: "Mercor",
          entityKind: "platform_harvester",
          evidenceKind: "receipt_message",
          evidenceRef: "msg-0001",
        },
        { db },
      );
      // GhostLoop Labs' repost chain backs a staffing-agency label.
      const ghostChain = listRepostChains({}, { db }).find((c) => c.company === "GhostLoop Labs");
      expect(ghostChain).toBeDefined();
      recordEntityEvidence(
        {
          company: "GhostLoop Labs",
          entityKind: "staffing_agency",
          evidenceKind: "chain",
          evidenceRef: ghostChain!.chainKey,
        },
        { db },
      );

      const report = getMarketForensicsReport({ db, now: "2026-11-01T00:00:00.000Z" });
      expect(report.analyticsOnly).toBe(true);
      expect(report.kpis.totalGigs).toBe(7);
      expect(report.kpis.unavailableCount).toBe(3);
      expect(report.kpis.reappearedCount).toBe(2);
      expect(report.kpis.multiUrlRoleCount).toBe(1);
      expect(report.kpis.totalScamIncidents).toBe(3);
      expect(report.kpis.platformHarvesterGigs).toBe(1);
      expect(report.kpis.platformHarvesterApps).toBe(1);
      expect(report.kpis.verifiedPlatformHarvesterGigs).toBe(1);
      expect(report.kpis.verifiedPlatformHarvesterApps).toBe(1);

      // Ghosting headline: no response / all applications, no maturity window.
      // applied(1) + ghosted(1) no reply, 1 expired, 2 rejected, 1 advanced, 1 withdrawn.
      expect(report.ghosting).toMatchObject({
        denominator: "all applications",
        total: 7,
        noResponse: 3,
        appliedNoReply: 2,
        expired: 1,
        rejected: 2,
        advanced: 1,
        withdrawn: 1,
        noResponsePct: 42.9,
      });
      // Withdrawn is neither ghosting nor a reply.
      const g = report.ghosting;
      expect(g.noResponse + g.rejected + g.advanced + g.withdrawn).toBe(g.total);

      // Age bands are a breakdown of the same applications and add up to the headline.
      expect(report.ghosting.byAgeBand.map((b) => [b.band, b.total])).toEqual([
        ["0-7", 1],
        ["8-14", 0],
        ["15-30", 2],
        ["over 30", 4],
      ]);
      const bandSum = (k: "total" | "noResponse" | "rejected" | "advanced" | "withdrawn") =>
        report.ghosting.byAgeBand.reduce((n, b) => n + b[k], 0);
      expect(bandSum("total")).toBe(g.total);
      expect(bandSum("noResponse")).toBe(g.noResponse);
      expect(bandSum("rejected")).toBe(g.rejected);
      expect(bandSum("withdrawn")).toBe(g.withdrawn);

      // Cohorts don't overlap: each application sits in exactly one.
      const { sameIdReappeared, multiIdReposted, singlePosting } = report.ghostingComparison;
      expect(sameIdReappeared).toMatchObject({ total: 2, noResponse: 1, rejected: 1, noResponsePct: 50 });
      expect(multiIdReposted).toMatchObject({
        total: 2,
        appliedNoReply: 1,
        expired: 1,
        noResponse: 2,
        noResponsePct: 100,
      });
      expect(singlePosting).toMatchObject({ total: 3, advanced: 1, rejected: 1, withdrawn: 1, noResponse: 0 });
      expect(sameIdReappeared.total + multiIdReposted.total + singlePosting.total).toBe(g.total);
      expect(sameIdReappeared.noResponse + multiIdReposted.noResponse + singlePosting.noResponse).toBe(
        g.noResponse,
      );

      // Labels: verified only with stored evidence.
      expect(report.topReposters[0]).toMatchObject({
        company: "GhostLoop Labs",
        extraDuplicateUrls: 1,
        entityKind: "staffing_agency",
        labelStatus: "verified",
        labelEvidenceRefs: [`chain:${ghostChain!.chainKey}`],
      });
      const platform = (name: string) =>
        report.platformHarvesterFunnels.platforms.find((p) => p.platform === name);
      expect(platform("Mercor")).toMatchObject({ labelStatus: "verified", labelEvidenceRefs: ["msg:msg-0001"] });
      expect(platform("micro1")).toMatchObject({ labelStatus: "unverified", labelEvidenceRefs: [] });
      expect(report.platformHarvesterFunnels.funnels.map((f) => `${f.source} -> ${f.target}`)).toEqual(
        expect.arrayContaining(["Crewlia -> micro1", "Begun -> Mercor"]),
      );

      // Named export: every named row carries its evidence; no evidence -> "unverified".
      const namedJson = buildForensicsExport(report, { named: true });
      expect(namedJson.mode).toBe("named");
      const namedPlatform = (name: string) => namedJson.platforms.find((p) => p.entity === name);
      expect(namedPlatform("Mercor")).toMatchObject({
        kind: "Platform Harvester",
        evidence: ["msg:msg-0001"],
      });
      expect(namedPlatform("micro1")).toMatchObject({ kind: "unverified", evidence: [] });
      for (const row of [
        ...namedJson.topReposters,
        ...namedJson.platforms,
        ...namedJson.funnels,
        ...namedJson.scamTaxonomy.incidents,
      ]) {
        expect(row.evidence).toBeDefined();
      }
      expect(namedJson.funnels.every((f) => (f.evidence ?? []).length > 0)).toBe(true);

      const namedMd = toMarkdownReport(report, { named: true });
      expect(namedMd).toContain("Named Export (with evidence)");
      expect(namedMd).toContain("GhostLoop Labs");
      expect(namedMd).toContain("Crewlia -> micro1");
      expect(namedMd).toContain("crewlia.example");
      expect(namedMd).toContain("Analytics-Only (Non-Blocking)");
      expect(namedMd).toMatch(/\| micro1 \| unverified \|.*\| none \|$/m);
      expect(namedMd).toMatch(/\| Mercor \| Platform Harvester \|.*\| msg:msg-0001 \|$/m);
      expect(namedMd).toContain("**3 of 7 applications (42.9%) got no response**");

      // Anonymized is the default and names nobody from the fixture.
      const fixtureNames = [
        "GhostLoop",
        "Boomerang",
        "SolidStartup",
        "QuietCorp",
        "Mercor",
        "micro1",
        "Crewlia",
        "Begun",
        "Ladders",
        "Alex",
        "crewlia.example",
        "msg-0001",
      ];
      const anonJson = JSON.stringify(buildForensicsExport(report));
      const anonMd = toMarkdownReport(report);
      for (const text of [anonJson, anonMd]) {
        const lower = text.toLowerCase();
        for (const name of fixtureNames) expect(lower).not.toContain(name.toLowerCase());
      }
      expect(buildForensicsExport(report).mode).toBe("anonymized");
      expect(buildForensicsExport(report).topChains).toBeUndefined();
      expect(anonMd).toContain("Anonymized Export");
      expect(anonMd).toContain("Entity #1");
      expect(anonMd).toContain("| unverified |");
      expect(anonMd).toContain("42.9%");
    } finally {
      db.close();
    }
  });

  it("rejects label evidence that doesn't hold up", () => {
    const db = openIsolatedDb(":memory:");
    try {
      seedGig(db, {
        key: "li:x1",
        sourceId: "linkedin",
        externalId: "x1",
        title: "Fractional CTO",
        company: "Acme Staffing",
        url: "https://linkedin.com/jobs/view/x1",
        firstSeen: "2026-10-01T00:00:00.000Z",
        lastSeen: "2026-10-02T00:00:00.000Z",
      });
      seedGig(db, {
        key: "li:x2",
        sourceId: "linkedin",
        externalId: "x2",
        title: "Fractional CTO",
        company: "Acme Staffing",
        url: "https://linkedin.com/jobs/view/x2",
        firstSeen: "2026-10-05T00:00:00.000Z",
        lastSeen: "2026-10-06T00:00:00.000Z",
      });
      rebuildRepostChains({ db });
      const chainKey = listRepostChains({}, { db })[0]!.chainKey;

      const base = { company: "Acme Staffing", entityKind: "staffing_agency" as const };
      expect(() =>
        recordEntityEvidence({ ...base, evidenceKind: "receipt_message", evidenceRef: "  " }, { db }),
      ).toThrow(/evidence reference is required/);
      expect(() =>
        recordEntityEvidence({ ...base, evidenceKind: "listing_url", urls: ["ftp://x.example/1"] }, { db }),
      ).toThrow(/http/);
      expect(() =>
        recordEntityEvidence({ ...base, evidenceKind: "receipt_message", urls: ["https://x.example"] }, { db }),
      ).toThrow(/listing_url/);
      expect(() =>
        recordEntityEvidence({ ...base, evidenceKind: "chain", evidenceRef: "nope::nope" }, { db }),
      ).toThrow(/no repost chain/);
      expect(() =>
        recordEntityEvidence(
          { company: "Other Co", entityKind: "aggregator", evidenceKind: "chain", evidenceRef: chainKey },
          { db },
        ),
      ).toThrow(/another company/);

      const stored = recordEntityEvidence(
        {
          ...base,
          evidenceKind: "listing_url",
          urls: ["https://linkedin.com/jobs/view/x1", "https://linkedin.com/jobs/view/x2"],
        },
        { db },
      );
      expect(stored).toHaveLength(2);
      // Idempotent per (company, kind, reference).
      recordEntityEvidence(
        { ...base, evidenceKind: "listing_url", urls: ["https://linkedin.com/jobs/view/x1"] },
        { db },
      );
      expect(listEntityEvidence({ company: "Acme Staffing" }, { db })).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("drops the sender name/email columns and redacts addresses in older stores", () => {
    const db = openIsolatedDb(":memory:");
    try {
      db.exec(`DROP TABLE scam_incidents`);
      db.exec(`CREATE TABLE scam_incidents (
        id TEXT PRIMARY KEY,
        occurred_at TEXT NOT NULL,
        category TEXT NOT NULL,
        entity_name TEXT NOT NULL,
        sender_name TEXT,
        sender_email TEXT,
        sender_domain TEXT,
        platform_funnel_source TEXT,
        platform_funnel_target TEXT,
        gig_key TEXT,
        url TEXT,
        summary TEXT NOT NULL,
        evidence_excerpt TEXT,
        source_channel TEXT NOT NULL DEFAULT 'manual',
        verified INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`);
      db.prepare(
        `INSERT INTO scam_incidents (id, occurred_at, category, entity_name, sender_name, sender_email,
          sender_domain, summary, evidence_excerpt, created_at, updated_at)
         VALUES ('old-1', '2026-10-01T00:00:00.000Z', 'impersonation', 'pat@shady.example', 'Pat Person',
          'pat@shady.example', 'shady.example', 'Mail from pat@shady.example', 'reply to pat@shady.example',
          '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
      ).run();

      ensureMarketForensicsSchema(db);

      const cols = (db.prepare(`PRAGMA table_info(scam_incidents)`).all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).not.toContain("sender_name");
      expect(cols).not.toContain("sender_email");
      const dump = JSON.stringify(db.prepare(`SELECT * FROM scam_incidents`).all());
      expect(dump).not.toContain("Pat Person");
      expect(dump).not.toContain("pat@");
      expect(listScamIncidents({}, { db })[0]).toMatchObject({
        entityName: "shady.example",
        senderDomain: "shady.example",
      });
    } finally {
      db.close();
    }
  });
});
