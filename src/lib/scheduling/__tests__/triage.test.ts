import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { getSchedulingRequest, listSchedulingRequests, prepareSchedulingRequests } from "../requests.js";
import { triageLabel, triageSchedulingRequests } from "../triage.js";
import type { Config } from "../../types.js";

const temp = useTempDb("scheduling-triage");
const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 26, 12);
const config = {
  sources: [],
  groups: [],
  profile: { name: "Applicant", roles: [], skills: [], timezone: "UTC" },
  applyProfile: { email: "owner@example.test", bookingUrl: "https://booking.example/default" },
} as unknown as Config;

function seed(db: DatabaseSync, key: string, opts: { stage?: string; stageAt?: string; unavailable?: string; daysAgo: number; state?: string }) {
  const seen = new Date(now - 60 * DAY).toISOString();
  db.prepare(`INSERT INTO gigs (key, source_id, external_id, title, company, url, status, first_seen, last_seen, unavailable_since)
    VALUES (?, 'board', ?, 'Platform Lead', 'Northwind', ?, 'applied', ?, ?, ?)`)
    .run(key, key, `https://northwind.example/jobs/${key}`, seen, seen, opts.unavailable ?? null);
  db.prepare(`INSERT INTO applications (gig_key, channel, submitted_at, stage, stage_updated_at) VALUES (?, 'manual', ?, ?, ?)`)
    .run(key, seen, opts.stage ?? "applied", opts.stageAt ?? null);
  return Number(db.prepare(`INSERT INTO scheduling_requests
      (channel, account, thread_id, message_id, gig_key, source_id, sender, received_at, meeting_type, state)
    VALUES ('board', 'owner', ?, ?, ?, 'board', 'recruiter@northwind.example', ?, 'technical', ?)`)
    .run(`t-${key}`, `m-${key}`, key, now - opts.daysAgo * DAY, opts.state ?? "pending").lastInsertRowid);
}

describe("triageLabel", () => {
  const base = { state: "pending" as const, receivedAt: now - 2 * DAY, replied: false };
  it("labels from the most direct evidence first", () => {
    expect(triageLabel({ ...base, replied: true, applicationStage: "rejected" }, now).label).toBe("answered");
    expect(triageLabel({ ...base, roundRecordedAt: new Date(now - DAY).toISOString() }, now).label).toBe("answered");
    expect(triageLabel({ ...base, roundRecordedAt: new Date(now - 5 * DAY).toISOString() }, now).label).toBe("owes-reply");
    expect(triageLabel({ ...base, applicationStage: "interview", stageUpdatedAt: new Date(now - DAY).toISOString() }, now).label).toBe("answered");
    expect(triageLabel({ ...base, applicationStage: "ghosted" }, now)).toEqual({ label: "stale", reason: "application ghosted" });
    expect(triageLabel({ ...base, gigUnavailableSince: "2026-12-01T00:00:00Z" }, now).label).toBe("stale");
    expect(triageLabel({ ...base, receivedAt: now - 30 * DAY }, now).label).toBe("stale");
    expect(triageLabel({ ...base, receivedAt: now - 30 * DAY }, now, 45).label).toBe("owes-reply");
    expect(triageLabel(base, now)).toEqual({ label: "owes-reply", reason: "2 days old, no reply seen" });
  });
});

describe("triageSchedulingRequests", () => {
  function seedAll() {
    const db = temp.db();
    const ids = {
      owes: seed(db, "owes", { daysAgo: 2 }),
      scheduled: seed(db, "scheduled", { daysAgo: 4, stage: "interview", stageAt: new Date(now - DAY).toISOString() }),
      rejected: seed(db, "rejected", { daysAgo: 3, stage: "rejected" }),
      old: seed(db, "old", { daysAgo: 40 }),
      sending: seed(db, "sending", { daysAgo: 1, state: "sending" }),
    };
    return { db, ids };
  }

  it("previews without writing anything", () => {
    const { db, ids } = seedAll();
    const result = triageSchedulingRequests(config, {}, { db }, now);
    expect(result).toMatchObject({
      dryRun: true, scanned: 5, skippedInFlight: 1, owesReplyWithoutDraft: 0,
      counts: { answered: 1, stale: 2, "owes-reply": 1 },
    });
    expect(result.requests.find((r) => r.id === ids.owes)?.draft).toContain("https://booking.example/default");
    expect(getSchedulingRequest(ids.owes, { db })).toMatchObject({ state: "pending", triage: null, triageDraft: null });
    expect(getSchedulingRequest(ids.scheduled, { db })?.state).toBe("pending");
  });

  it("stores labels and the suggested reply apart from the send path", () => {
    const { db, ids } = seedAll();
    triageSchedulingRequests(config, { dryRun: false }, { db }, now);
    const owes = getSchedulingRequest(ids.owes, { db })!;
    expect(owes).toMatchObject({ state: "pending", draft: null, triage: "owes-reply" });
    expect(owes.triageDraft).toContain("https://booking.example/default");
    expect(getSchedulingRequest(ids.scheduled, { db })).toMatchObject({ state: "answered", triage: "answered" });
    expect(getSchedulingRequest(ids.rejected, { db })).toMatchObject({ state: "pending", triage: "stale", triageReason: "application rejected" });
    expect(getSchedulingRequest(ids.old, { db })).toMatchObject({ state: "pending", triage: "stale" });
    expect(getSchedulingRequest(ids.sending, { db })).toMatchObject({ state: "sending", triage: null });
  });

  it("keeps the scheduling review from drafting a stale request", () => {
    const { db, ids } = seedAll();
    triageSchedulingRequests(config, { dryRun: false }, { db }, now);
    prepareSchedulingRequests(config, { db }, now);
    const byId = new Map(listSchedulingRequests({ db }).map((r) => [r.id, r]));
    expect(byId.get(ids.rejected)).toMatchObject({ state: "pending", draft: null });
    expect(byId.get(ids.old)).toMatchObject({ state: "pending", draft: null });
    expect(byId.get(ids.owes)?.state).toBe("drafted");
  });

  it("counts owes-reply rows it cannot draft for", () => {
    const db = temp.db();
    seed(db, "owes", { daysAgo: 2 });
    const bare = { ...config, applyProfile: { email: "owner@example.test" } } as Config;
    expect(triageSchedulingRequests(bare, {}, { db }, now)).toMatchObject({ owesReplyWithoutDraft: 1, counts: { "owes-reply": 1 } });
  });
});
