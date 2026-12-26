import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { ensurePeopleSchema } from "../../store/people.js";
import { approachFromChannel, backfillApplicationApproach, deriveApproach, setApplicationApproach } from "../approach.js";
import { getAnalyticsScoreboard } from "../scoreboard.js";

const temp = useTempDb("analytics-approach");
const submittedAt = "2026-12-01T10:00:00.000Z";

function seedApp(db: DatabaseSync, key: string, channel: string, stage = "applied") {
  db.prepare(`INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen)
    VALUES (?, 'board', ?, 'Platform Lead', 'Northwind', ?, 'applied', ?, ?)`)
    .run(key, key, `https://northwind.example/jobs/${key}`, submittedAt, submittedAt);
  db.prepare("INSERT INTO applications (gig_key, channel, submitted_at, stage) VALUES (?, ?, ?, ?)")
    .run(key, channel, submittedAt, stage);
}

function addMessage(db: DatabaseSync, key: string, kind: "inbound-message" | "outbound-message", occurredAt: string) {
  ensurePeopleSchema(db);
  db.prepare(`INSERT INTO interactions (gig_key, kind, occurred_at, summary, source, created_at) VALUES (?, ?, ?, 'message', 'mail', ?)`)
    .run(key, kind, occurredAt, occurredAt);
}

function approachOf(db: DatabaseSync, key: string) {
  return db.prepare("SELECT approach, approach_provenance AS provenance FROM applications WHERE gig_key = ?").get(key);
}

describe("deriveApproach", () => {
  it("reads approach words from a channel label, not a place name", () => {
    expect(approachFromChannel("referral")).toBe("referral");
    expect(approachFromChannel("LinkedIn > cold email")).toBe("direct_outreach");
    expect(approachFromChannel("recruiter_reach")).toBe("inbound");
    expect(approachFromChannel("linkedin")).toBeUndefined();
    expect(approachFromChannel("manual")).toBeUndefined();
  });

  it("prefers the most direct evidence", () => {
    const day = (d: number) => new Date(Date.parse(submittedAt) + d * 86_400_000).toISOString();
    expect(deriveApproach({ channel: "linkedin", submittedAt }, { LinkedIn: "inbound" }))
      .toEqual({ approach: "inbound", provenance: "backfill-channel-map" });
    expect(deriveApproach({ channel: "linkedin", submittedAt, personRelations: ["recruiter", "referrer"] }).approach).toBe("referral");
    expect(deriveApproach({ channel: "linkedin", submittedAt, interactions: [
      { kind: "inbound-message", occurredAt: day(-2) }, { kind: "outbound-message", occurredAt: day(0) },
    ] })).toEqual({ approach: "inbound", provenance: "backfill-interactions" });
    expect(deriveApproach({ channel: "linkedin", submittedAt, interactions: [{ kind: "outbound-message", occurredAt: day(1) }] }).approach)
      .toBe("direct_outreach");
    expect(deriveApproach({ channel: "linkedin", submittedAt, interactions: [{ kind: "outbound-message", occurredAt: day(10) }] }))
      .toEqual({ approach: "platform_apply", provenance: "backfill-default" });
    expect(deriveApproach({ channel: "cold-dm", submittedAt })).toEqual({ approach: "direct_outreach", provenance: "backfill-channel" });
  });
});

describe("backfillApplicationApproach", () => {
  it("previews by default, fills on apply, and never overwrites the owner's value", () => {
    const db = temp.db();
    seedApp(db, "plain", "linkedin");
    seedApp(db, "dm", "linkedin");
    addMessage(db, "dm", "outbound-message", "2026-12-01T12:00:00.000Z");
    seedApp(db, "intro", "warm intro");
    seedApp(db, "owner", "linkedin");
    setApplicationApproach("owner", "inbound", { db });

    const preview = backfillApplicationApproach({}, { db });
    expect(preview).toMatchObject({
      dryRun: true, scanned: 4, filled: 3, skippedRecorded: 1,
      byApproach: { platform_apply: 1, direct_outreach: 1, referral: 1, inbound: 0 },
    });
    expect(approachOf(db, "plain")).toEqual({ approach: null, provenance: null });

    backfillApplicationApproach({ dryRun: false }, { db });
    expect(approachOf(db, "plain")).toEqual({ approach: "platform_apply", provenance: "backfill-default" });
    expect(approachOf(db, "dm")).toEqual({ approach: "direct_outreach", provenance: "backfill-interactions" });
    expect(approachOf(db, "intro")).toEqual({ approach: "referral", provenance: "backfill-channel" });
    expect(approachOf(db, "owner")).toEqual({ approach: "inbound", provenance: "recorded" });

    backfillApplicationApproach({ dryRun: false, channelMap: { linkedin: "referral" } }, { db });
    expect(approachOf(db, "plain")).toEqual({ approach: "referral", provenance: "backfill-channel-map" });
    expect(approachOf(db, "owner")).toEqual({ approach: "inbound", provenance: "recorded" });
  });

  it("refuses to record an approach for a gig with no application", () => {
    expect(() => setApplicationApproach("missing", "referral", { db: temp.db() })).toThrow(/No application/);
  });
});

describe("scoreboard by approach", () => {
  it("shows outcomes per approach and how many are set", () => {
    const db = temp.db();
    seedApp(db, "a", "linkedin", "interview");
    seedApp(db, "b", "linkedin", "rejected");
    seedApp(db, "c", "linkedin");
    seedApp(db, "d", "linkedin");
    setApplicationApproach("a", "direct_outreach", { db });
    setApplicationApproach("b", "platform_apply", { db });
    backfillApplicationApproach({ dryRun: false }, { db });
    db.prepare("UPDATE applications SET approach = NULL, approach_provenance = NULL WHERE gig_key = 'd'").run();

    const board = getAnalyticsScoreboard({ db, now: "2026-12-26T12:00:00.000Z", groupBy: "approach", includeEstimatedCohorts: false });
    const byKey = new Map(board.attribution.byApproach!.map((b) => [b.key, b]));
    expect(byKey.get("direct_outreach")).toMatchObject({ n: 1, positiveStage: 1 });
    expect(byKey.get("platform_apply")).toMatchObject({ n: 2, rejected: 1 });
    expect(byKey.get("unset")).toMatchObject({ n: 1 });
    expect(board.attribution.byChannel).toBeUndefined();
    expect(board.kpis.approachCoverage).toEqual({ setCount: 3, recordedCount: 2, unsetCount: 1 });
  });
});
