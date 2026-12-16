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
  repostChainKey,
  anonymizeReport,
  toMarkdownReport,
} from "../market-forensics.js";
import { companyRoleKey } from "../../apply/dedupe.js";
import { platformPullRates, reportingHistory } from "../../metrics/metrics-calc.js";
import { listApplicationLedger, listStageHistory } from "../applications.js";
import { listGigs } from "../gigs.js";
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

type Db = ReturnType<typeof openIsolatedDb>;

const NOW = "2026-12-16T00:00:00.000Z";
const OWNER_LISTS = {
  platformHarvesters: ["Ethos", "Mercor", "Outlier"],
  aggregators: ["Jobgether"],
  staffingAgencies: ["Robert Half"],
};

function withDb(fn: (db: Db) => void) {
  const db = openIsolatedDb(":memory:");
  try {
    fn(db);
  } finally {
    db.close();
  }
}

let seq = 0;
function gig(
  db: Db,
  company: string | null,
  title: string,
  extra: Partial<Parameters<typeof seedGig>[1]> = {},
): string {
  seq += 1;
  const sourceId = extra.sourceId ?? "linkedin";
  const externalId = extra.externalId ?? `g${seq}`;
  const key = extra.key ?? `${sourceId}:${externalId}`;
  seedGig(db, {
    key,
    sourceId,
    externalId,
    title,
    company,
    url: extra.url ?? `https://${sourceId}.example/jobs/${externalId}`,
    firstSeen: extra.firstSeen ?? "2026-11-01T00:00:00.000Z",
    lastSeen: extra.lastSeen ?? "2026-11-20T00:00:00.000Z",
    ...extra,
  });
  return key;
}

describe("market forensics store", () => {
  it("creates its tables idempotently, with no column for a person's name or email", () => {
    withDb((db) => {
      ensureMarketForensicsSchema(db);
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
      const cols = (db.prepare("PRAGMA table_info(scam_incidents)").all() as Array<{ name: string; dflt_value: string | null }>);
      expect(cols.map((c) => c.name)).not.toContain("sender_name");
      expect(cols.map((c) => c.name)).not.toContain("sender_email");
      expect(cols.find((c) => c.name === "verified")?.dflt_value).toBe("0");
    });
  });

  it("drops sender name/email columns and adds the repost count on a table from an earlier build", () => {
    withDb((db) => {
      db.exec(`DROP TABLE repost_chain_members; DROP TABLE repost_chains; DROP TABLE scam_incidents;
        CREATE TABLE repost_chains (chain_key TEXT PRIMARY KEY, company TEXT NOT NULL, norm_company TEXT NOT NULL,
          title TEXT NOT NULL, norm_title TEXT NOT NULL, entity_kind TEXT NOT NULL DEFAULT 'employer',
          listing_count INTEGER NOT NULL DEFAULT 1, distinct_url_count INTEGER NOT NULL DEFAULT 1,
          reappeared_count INTEGER NOT NULL DEFAULT 0, unavailable_count INTEGER NOT NULL DEFAULT 0,
          applications_count INTEGER NOT NULL DEFAULT 0, response_count INTEGER NOT NULL DEFAULT 0,
          interview_count INTEGER NOT NULL DEFAULT 0, rejection_count INTEGER NOT NULL DEFAULT 0,
          evicted_duplicate_count INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
          days_span INTEGER NOT NULL DEFAULT 0, avg_days_between_reposts REAL,
          analytics_only INTEGER NOT NULL DEFAULT 1, notes TEXT, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE scam_incidents (id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, category TEXT NOT NULL,
          entity_name TEXT NOT NULL, sender_name TEXT, sender_email TEXT, sender_domain TEXT,
          platform_funnel_source TEXT, platform_funnel_target TEXT, gig_key TEXT, url TEXT, summary TEXT NOT NULL,
          evidence_excerpt TEXT, source_channel TEXT NOT NULL DEFAULT 'email',
          verified INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL) STRICT;
        INSERT INTO scam_incidents (id, occurred_at, category, entity_name, sender_name, sender_email, summary, created_at)
          VALUES ('old', '2026-12-01', 'impersonation', 'X', 'Jane Doe', 'jane@x.example', 's', '2026-12-01');`);
      ensureMarketForensicsSchema(db);
      const incidentCols = (db.prepare("PRAGMA table_info(scam_incidents)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(incidentCols).not.toContain("sender_name");
      expect(incidentCols).not.toContain("sender_email");
      expect(JSON.stringify(listScamIncidents({}, { db }))).not.toMatch(/Jane|jane@/);
      const chainCols = (db.prepare("PRAGMA table_info(repost_chains)").all() as Array<{ name: string }>).map((c) => c.name);
      expect(chainCols).toContain("same_board_repost_count");
    });
  });

  it("filters noise company names and placeholder titles", () => {
    expect(isNoiseCompany("United States")).toBe(true);
    expect(isNoiseCompany("Ladders Premium Locked")).toBe(true);
    expect(isNoiseCompany("unknown")).toBe(true);
    expect(isNoiseCompany("Acme Robotics")).toBe(false);

    expect(isPlaceholderTitle("(title not shown in tracker)")).toBe(true);
    expect(isPlaceholderTitle("Untitled")).toBe(true);
    expect(isPlaceholderTitle("Staff Platform Engineer")).toBe(false);
    expect(repostChainKey("Unknown", "Staff Engineer")).toBeNull();
  });
});

describe("item 2: owner company lists", () => {
  it("labels nothing with the default (empty) lists", () => {
    expect(classifyEntityKind("Mercor")).toBe("employer");
    expect(classifyEntityKind("Robert Half")).toBe("employer");
    expect(classifyEntityKind("Jobgether")).toBe("employer");
  });

  it("matches whole company names, never substrings: 'Ethos Life' and 'Outlier Ventures' are not labelled", () => {
    expect(classifyEntityKind("Ethos", OWNER_LISTS)).toBe("platform_harvester");
    expect(classifyEntityKind("Mercor, Inc.", OWNER_LISTS)).toBe("platform_harvester");
    expect(classifyEntityKind("OUTLIER", OWNER_LISTS)).toBe("platform_harvester");
    expect(classifyEntityKind("Ethos Life", OWNER_LISTS)).toBe("employer");
    expect(classifyEntityKind("Outlier Ventures", OWNER_LISTS)).toBe("employer");
    expect(classifyEntityKind("Jobgether", OWNER_LISTS)).toBe("aggregator");
    expect(classifyEntityKind("Robert Half", OWNER_LISTS)).toBe("staffing_agency");
    expect(classifyEntityKind("Robert Half Technology", OWNER_LISTS)).toBe("employer");
  });

  it("reports owner-listed platforms as known and incident-only platforms as unverified until a verified incident", () => {
    withDb((db) => {
      gig(db, "Ethos", "AI Trainer");
      gig(db, "Ethos Life", "Senior Actuary");
      gig(db, "Outlier Ventures", "Investment Associate");
      recordScamIncident(
        { category: "platform_harvest", entityName: "SomeFunnel", summary: "Pushed into a talent pool." },
        { db, now: NOW },
      );
      const report = getMarketForensicsReport({ db, lists: OWNER_LISTS, now: NOW });
      const platforms = report.platformHarvesterFunnels.platforms;
      expect(platforms.map((p) => p.platform).sort()).toEqual(["Ethos", "SomeFunnel"]);
      expect(platforms.find((p) => p.platform === "Ethos")).toMatchObject({ basis: "owner_list", verified: true, gigCount: 1 });
      expect(platforms.find((p) => p.platform === "SomeFunnel")).toMatchObject({ basis: "unverified_incident", verified: false });
      expect(report.kpis.platformHarvesterGigs).toBe(1);

      recordScamIncident(
        { category: "platform_harvest", entityName: "SomeFunnel", summary: "Second one.", url: "https://x.example/p", verified: true },
        { db, now: NOW },
      );
      const again = getMarketForensicsReport({ db, lists: OWNER_LISTS, now: NOW });
      expect(again.platformHarvesterFunnels.platforms.find((p) => p.platform === "SomeFunnel")).toMatchObject({
        basis: "verified_incident",
        verified: true,
        incidentCount: 2,
      });
    });
  });
});

describe("item 3: scam incident ledger", () => {
  it("is unverified by default and refuses verified without evidence or a url", () => {
    withDb((db) => {
      const inc = recordScamIncident(
        { id: "i1", category: "impersonation", entityName: "Acme", summary: "Fake recruiter." },
        { db, now: NOW },
      );
      expect(inc.verified).toBe(false);
      expect(() =>
        recordScamIncident({ id: "i1", category: "impersonation", entityName: "Acme", summary: "Fake recruiter.", verified: true }, { db }),
      ).toThrow(/evidenceExcerpt or url/);
      expect(listScamIncidents({ verifiedOnly: true }, { db })).toHaveLength(0);

      const ok = recordScamIncident(
        { id: "i1", category: "impersonation", entityName: "Acme", summary: "Fake recruiter.", evidenceExcerpt: "\"Pay $50 to proceed\"", verified: true },
        { db, now: NOW },
      );
      expect(ok.verified).toBe(true);
    });
  });

  it("re-recording an id keeps stored fields and verification", () => {
    withDb((db) => {
      recordScamIncident(
        {
          id: "i2",
          occurredAt: "2026-12-01T00:00:00.000Z",
          category: "platform_harvest",
          entityName: "Funnel",
          summary: "First.",
          url: "https://x.example/listing",
          evidenceExcerpt: "excerpt",
          platformFunnelSource: "Brand",
          platformFunnelTarget: "Platform",
          gigKey: "linkedin:1",
          senderDomain: "funnel.example",
          sourceChannel: "board",
          verified: true,
        },
        { db, now: "2026-12-01T01:00:00.000Z" },
      );
      const again = recordScamIncident(
        { id: "i2", category: "platform_harvest", entityName: "Funnel", summary: "Updated summary." },
        { db, now: NOW },
      );
      expect(again).toMatchObject({
        occurredAt: "2026-12-01T00:00:00.000Z",
        summary: "Updated summary.",
        url: "https://x.example/listing",
        evidenceExcerpt: "excerpt",
        platformFunnelSource: "Brand",
        platformFunnelTarget: "Platform",
        gigKey: "linkedin:1",
        senderDomain: "funnel.example",
        sourceChannel: "board",
        verified: true,
        createdAt: "2026-12-01T01:00:00.000Z",
      });
      // verified: false on a re-record does not reset a verified incident.
      expect(
        recordScamIncident({ id: "i2", category: "platform_harvest", entityName: "Funnel", summary: "x", verified: false }, { db }).verified,
      ).toBe(true);
      // A later verify succeeds on the evidence already stored.
      recordScamIncident({ id: "i3", category: "pay_to_play", entityName: "Y", summary: "s", url: "https://y.example" }, { db });
      expect(recordScamIncident({ id: "i3", category: "pay_to_play", entityName: "Y", summary: "s", verified: true }, { db }).verified).toBe(true);
    });
  });

  it("stores a sender's domain only, never a name or address", () => {
    withDb((db) => {
      const inc = recordScamIncident(
        { category: "impersonation", entityName: "Acme", summary: "Spoofed.", senderEmail: "Jane.Doe@Recruit.Example" },
        { db, now: NOW },
      );
      expect(inc.senderDomain).toBe("recruit.example");
      const row = db.prepare("SELECT * FROM scam_incidents WHERE id = ?").get(inc.id);
      expect(JSON.stringify(row)).not.toMatch(/jane/i);
      expect(inc.id).not.toMatch(/jane/i);
    });
  });
});

describe("item 4: repost chains", () => {
  it("keys chains with companyRoleKey and counts extra listing ids on one board", () => {
    withDb((db) => {
      gig(db, "Northwind Corp.", "Staff Platform Engineer", { externalId: "1001", firstSeen: "2026-10-01T00:00:00.000Z" });
      gig(db, "Northwind", "Staff Platform Engineer (Remote)", { externalId: "1002", firstSeen: "2026-10-11T00:00:00.000Z" });
      gig(db, "Northwind", "Staff Platform Engineer", { externalId: "1003", firstSeen: "2026-10-21T00:00:00.000Z" });
      const res = rebuildRepostChains({ db, now: NOW });
      expect(res.analyticsOnly).toBe(true);
      const chains = listRepostChains({ includeMembers: true }, { db });
      expect(chains).toHaveLength(1);
      expect(chains[0]!.chainKey).toBe(companyRoleKey("Northwind Corp.", "Staff Platform Engineer"));
      expect(chains[0]).toMatchObject({ listingCount: 3, sameBoardRepostCount: 2, avgDaysBetweenReposts: 10, analyticsOnly: true });
      expect(chains[0]!.members).toHaveLength(3);
    });
  });

  it("does not count copies on two boards or a merged gig's alias URLs as reposts", () => {
    withDb((db) => {
      const key = gig(db, "Contoso", "Head of Data", { sourceId: "linkedin", externalId: "c1" });
      gig(db, "Contoso", "Head of Data", { sourceId: "indeed", externalId: "c2" });
      db.prepare("INSERT INTO gig_aliases (alias_key, gig_key, source_id, external_id, url) VALUES (?, ?, ?, ?, ?)").run(
        "wellfound:c3",
        key,
        "wellfound",
        "c3",
        "https://wellfound.example/jobs/c3",
      );
      db.prepare("INSERT INTO gig_aliases (alias_key, gig_key, source_id, external_id, url) VALUES (?, ?, ?, ?, ?)").run(
        "linkedin:c4",
        key,
        "linkedin",
        "c4",
        "https://linkedin.example/jobs/c4",
      );
      rebuildRepostChains({ db, now: NOW });
      expect(listRepostChains({}, { db })).toHaveLength(0);
      expect(getMarketForensicsReport({ db, now: NOW }).kpis.multiIdRoleCount).toBe(0);
    });
  });

  it("keeps different roles that share a key apart (sameCompanyRole)", () => {
    withDb((db) => {
      gig(db, "Fabrikam", "Account Executive (Remote - EMEA)", { externalId: "e1" });
      gig(db, "Fabrikam", "Account Executive (Remote - APAC)", { externalId: "a1" });
      rebuildRepostChains({ db, now: NOW });
      expect(listRepostChains({}, { db })).toHaveLength(0);
    });
  });

  it("keeps a same-id relist chain, notes and manual members across rebuilds", () => {
    withDb((db) => {
      gig(db, "Tailspin", "Data Engineer", { externalId: "t1", reappearedAt: "2026-11-15T00:00:00.000Z" });
      rebuildRepostChains({ db, now: NOW });
      const [chain] = listRepostChains({}, { db });
      expect(chain).toMatchObject({ reappearedCount: 1, sameBoardRepostCount: 0 });
      db.prepare("UPDATE repost_chains SET notes = 'watch' WHERE chain_key = ?").run(chain!.chainKey);
      db.prepare(
        `INSERT INTO repost_chain_members (chain_key, gig_key, source_id, external_id, url, title, first_seen_at)
         VALUES (?, NULL, 'email', NULL, 'mailto:alert', 'Data Engineer', '2026-11-02T00:00:00.000Z')`,
      ).run(chain!.chainKey);
      rebuildRepostChains({ db, now: NOW });
      const [after] = listRepostChains({ includeMembers: true }, { db });
      expect(after!.notes).toBe("watch");
      expect(after!.members!.some((m) => m.gigKey === null)).toBe(true);
    });
  });

  it("leaves staffing agencies out of the repeat-reposter ranking", () => {
    withDb((db) => {
      gig(db, "Robert Half", "Java Developer", { externalId: "rh1" });
      gig(db, "Robert Half", "Java Developer", { externalId: "rh2" });
      gig(db, "Robert Half", "Java Developer", { externalId: "rh3" });
      gig(db, "Northwind", "Analyst", { externalId: "n1" });
      gig(db, "Northwind", "Analyst", { externalId: "n2" });
      rebuildRepostChains({ db, lists: OWNER_LISTS, now: NOW });
      expect(listRepostChains({ entityKind: "staffing_agency" }, { db })).toHaveLength(1);
      const report = getMarketForensicsReport({ db, lists: OWNER_LISTS, now: NOW });
      expect(report.topReposters.map((r) => r.company)).toEqual(["Northwind"]);
      expect(report.topReposters[0]).toMatchObject({ sameBoardReposts: 1, roleCount: 1 });
    });
  });

  it("does not turn a single 'Ethos Life' posting into a harvester chain", () => {
    withDb((db) => {
      gig(db, "Ethos Life", "Senior Actuary");
      gig(db, "Ethos", "AI Trainer");
      rebuildRepostChains({ db, lists: OWNER_LISTS, now: NOW });
      const chains = listRepostChains({}, { db });
      expect(chains.map((c) => [c.company, c.entityKind])).toEqual([["Ethos", "platform_harvester"]]);
    });
  });
});

describe("item 5: ghosting cohorts and pulls", () => {
  function seedLedger(db: Db) {
    // Single postings
    seedApp(db, gig(db, "A1", "Role"), "linkedin", "2026-12-12T00:00:00.000Z", "applied"); // silent, 4 days
    seedApp(db, gig(db, "A2", "Role"), "linkedin", "2026-12-05T00:00:00.000Z", "viewed"); // silent, 11 days
    seedApp(db, gig(db, "A3", "Role"), "linkedin", "2026-11-25T00:00:00.000Z", "expired"); // expired, 21 days
    seedApp(db, gig(db, "A4", "Role"), "linkedin", "2026-10-01T00:00:00.000Z", "rejected");
    seedApp(db, gig(db, "A5", "Role"), "linkedin", "2026-10-01T00:00:00.000Z", "interview");
    seedApp(db, gig(db, "A6", "Role"), "linkedin", "2026-10-01T00:00:00.000Z", "withdrawn");
    // Undated application with no reply
    const undated = gig(db, "A7", "Role");
    recordApplication(
      { gigKey: undated, channel: "linkedin", submittedAt: "2026-09-01T00:00:00.000Z", dateKnown: false, resumeUsed: null, answersUsed: null, confirmation: null },
      { db },
    );
    // Multi-id repost on one board
    const m1 = gig(db, "Multi", "Engineer", { externalId: "m1" });
    gig(db, "Multi", "Engineer", { externalId: "m2" });
    seedApp(db, m1, "linkedin", "2026-10-01T00:00:00.000Z", "applied"); // silent, over 30
    // Same-id relist: applied, pulled, back under the same id, applied again
    const r1 = gig(db, "Relist", "Designer", { externalId: "r1", reappearedAt: "2026-11-10T00:00:00.000Z" });
    seedApp(db, r1, "linkedin", "2026-11-01T00:00:00.000Z", "expired");
    setApplicationStage(r1, "applied", { source: "manual", at: "2026-11-12T00:00:00.000Z" }, { db });
    // Same id back, but the application predates tracking (unknown date)
    const r2 = gig(db, "Relist2", "Designer", { externalId: "r2", reappearedAt: "2026-11-10T00:00:00.000Z" });
    recordApplication(
      { gigKey: r2, channel: "linkedin", submittedAt: "2026-11-20T00:00:00.000Z", dateKnown: false, resumeUsed: null, answersUsed: null, confirmation: null },
      { db },
    );
    rebuildRepostChains({ db, now: NOW });
  }

  it("headline is no response / all applications; withdrawn is not ghosted; no maturity window", () => {
    withDb((db) => {
      seedLedger(db);
      const { ghosting } = getMarketForensicsReport({ db, now: NOW });
      // 10 applications: silent A1 A2 A7 m1 r1 r2 = 6, expired A3 = 1, rejected 1, positive 1, withdrawn 1
      expect(ghosting.all).toMatchObject({ total: 10, silent: 6, expired: 1, noResponse: 7, rejected: 1, positive: 1, withdrawn: 1 });
      expect(ghosting.all.noResponsePct).toBe(70);
      // A 4-day-old application with no reply is already counted.
      expect(ghosting.ageBands["0-7"]).toBe(1);
    });
  });

  it("age bands break down dated no-response applications; date_known = 0 rows are counted apart", () => {
    withDb((db) => {
      seedLedger(db);
      const { ageBands } = getMarketForensicsReport({ db, now: NOW }).ghosting;
      expect(ageBands).toEqual({ "0-7": 1, "8-14": 1, "15-30": 1, "over-30": 2, dated: 5, undated: 2 });
    });
  });

  it("cohorts are disjoint, sum to all applications, and the same-id relist counts re-applications", () => {
    withDb((db) => {
      seedLedger(db);
      const { ghosting } = getMarketForensicsReport({ db, now: NOW });
      const c = ghosting.cohorts;
      expect(c.sameIdRelist).toMatchObject({ total: 1, noResponse: 1, reapplied: 1 });
      expect(c.sameIdRelistUndated).toMatchObject({ total: 1, noResponse: 1 });
      expect(c.multiIdRepost).toMatchObject({ total: 1, noResponse: 1 });
      expect(c.singlePosting).toMatchObject({ total: 7, expired: 1, withdrawn: 1 });
      expect(c.sameIdRelist.total + c.sameIdRelistUndated.total + c.multiIdRepost.total + c.singlePosting.total).toBe(
        ghosting.all.total,
      );
      for (const k of ["silent", "expired", "rejected", "positive", "withdrawn"] as const) {
        expect(c.sameIdRelist[k] + c.sameIdRelistUndated[k] + c.multiIdRepost[k] + c.singlePosting[k]).toBe(ghosting.all[k]);
      }
    });
  });

  it("pulled counts are platformPullRates(), the /metrics numbers", () => {
    withDb((db) => {
      seedLedger(db);
      const pulled = gig(db, "Pulled", "Role", { status: "applied" });
      seedApp(db, pulled, "linkedin", "2026-11-01T00:00:00.000Z", "applied");
      db.prepare("UPDATE gigs SET outcome_reason = 'client-pulled' WHERE key = ?").run(pulled);
      const gigs = listGigs({}, { db });
      const expected = platformPullRates(gigs, listApplicationLedger({ db }), reportingHistory(gigs, listStageHistory({}, { db })));
      const { pulls } = getMarketForensicsReport({ db, now: NOW });
      expect(pulls.pulls).toBe(1);
      expect(pulls.pulls).toBe(expected.reduce((s, r) => s + r.pulls, 0));
      expect(pulls.applications).toBe(expected.reduce((s, r) => s + r.applications, 0));
      expect(pulls.byPlatform.map((r) => [r.platform, r.applications, r.pulls]).sort()).toEqual(
        expected.map((r) => [r.platform, r.applications, r.pulls]).sort(),
      );
    });
  });

  it("prints denominators in the Markdown", () => {
    withDb((db) => {
      seedLedger(db);
      const md = toMarkdownReport(getMarketForensicsReport({ db, now: NOW }));
      expect(md).toContain("No response: 7 of 10 (70%) applications.");
      expect(md).toContain("| Withdrawn (not ghosting, not a reply) | 1 |");
    });
  });
});

describe("item 6: anonymized export", () => {
  it("strips names and free text from JSON and Markdown alike, keeping category counts", () => {
    withDb((db) => {
      gig(db, "Mercor", "Secret Role Title", { externalId: "x1" });
      gig(db, "Mercor", "Secret Role Title", { externalId: "x2" });
      rebuildRepostChains({ db, lists: OWNER_LISTS, now: NOW });
      recordScamIncident(
        {
          category: "platform_harvest",
          entityName: "Mercor",
          platformFunnelSource: "BaitBrand",
          platformFunnelTarget: "Mercor",
          summary: "Recruiter Jane Doe sent a bait link",
          evidenceExcerpt: "Hi, I am Jane Doe",
          url: "https://evidence.example/jane",
          senderDomain: "baitbrand.example",
          verified: true,
        },
        { db, now: NOW },
      );
      const report = getMarketForensicsReport({ db, lists: OWNER_LISTS, now: NOW });
      expect(JSON.stringify(report)).toContain("Jane Doe");

      const anon = anonymizeReport(report);
      const json = JSON.stringify(anon);
      const md = toMarkdownReport(report, { anonymize: true });
      for (const out of [json, md]) {
        for (const secret of ["Mercor", "BaitBrand", "Secret Role Title", "Jane", "evidence.example", "baitbrand.example"]) {
          expect(out).not.toContain(secret);
        }
      }
      expect(anon.anonymized).toBe(true);
      expect(anon.scamTaxonomy.recentIncidents).toEqual([]);
      expect(anon.scamTaxonomy.byCategory.find((c) => c.category === "platform_harvest")).toMatchObject({ count: 1, verifiedCount: 1 });
      expect(md).toContain("Platform Harvester #1");
      expect(md).toContain("`platform_harvest`) | 1 | 1 |");
    });
  });
});
