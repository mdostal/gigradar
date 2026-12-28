import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startScheduler } from "../../../scheduler/index.js";
import { runDailyApply } from "../../../scheduler/daily-apply.js";
import { listIssues } from "../../notify/issues.js";
import { recordApplication } from "../../store/applications.js";
import { saveResume } from "../../documents/resume-store.js";
import { closeDb, getDb } from "../../store/db.js";
import { getGig, recordScan, setStatus } from "../../store/gigs.js";
import {
  enqueueApplication,
  getApplyItem,
  peekNextApplyItem,
  setPriorityLevel,
  listApplyQueue,
  saveDraft,
  setDraftStatus,
} from "../../store/index.js";
import type { Config, Gig } from "../../types.js";
import { applyOverview, enqueueGigForApply } from "../apply-loop.js";
import { createFixtureActuator } from "../engine/testing/fixture-actuator.js";
import {
  computeSlotBudget,
  DEFAULT_APPLY_PACING,
  DEFAULT_LINKEDIN_EASY_APPLY_LIMIT,
  nextUtcDayResetIso,
  rescoreAndPruneApplyQueue,
  resolveApplyPacing,
  resolveSlotIndex,
  scoreQueueCandidate,
} from "../pacing.js";
import { nextApplyItem, platformDailyCap, remainingToday } from "../queue.js";
import { rememberAnswer } from "../answer-memory.js";
import type { FillAction } from "../engine/types.js";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

const FIXTURES = path.resolve(import.meta.dirname, "../engine/drivers/__fixtures__/greenhouse");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, `${name}.html`), "utf8");
const SUBMIT = '[id="application-form"] [type="submit"]';

let tmpDir: string;
let db: DatabaseSync;
let resumePath: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-apply-pacing-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
  vi.stubEnv("XDG_DATA_HOME", tmpDir);
  db = getDb();
  resumePath = saveResume(Buffer.from("%PDF-1.4 test"), "application/pdf", "r1").path;
});

afterEach(() => {
  vi.unstubAllEnvs();
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function baseConfig(extra: Partial<Config> = {}): Config {
  return {
    profile: { name: "Alex Rivera", roles: ["Staff Engineer"], skills: ["TypeScript"], timezone: "America/Chicago" },
    sources: [{ id: "src", name: "Source", type: "custom-api", enabled: true }],
    groups: [
      {
        id: "main",
        label: "Main",
        roleArea: {
          coreTitles: ["Staff Engineer", "Principal Engineer", "CTO"],
          keywords: ["typescript", "distributed", "architecture"],
          redKeywords: ["intern", "junior"],
        },
        needs: {
          freshStageOnly: false,
          remoteOnly: true,
          engagementProfiles: [
            {
              id: "ft",
              label: "Full-time",
              types: ["full-time"],
              rateUnit: "year",
              minRate: 180_000,
              highRate: 300_000,
              maxHours: 40,
              maxHoursAtHighRate: 40,
            },
          ],
        },
      },
    ],
    applyProfile: {
      email: "alex@example.com",
      phone: "+1 555 0100",
      linkedInUrl: "https://www.linkedin.com/in/alex-rivera-example",
      resumes: [{ id: "r1", label: "Main", path: resumePath }],
    },
    applicationTerms: { hourlyAsk: 140, hourlyFloor: 0, annualFloor: 0, annualAsk: 185_000, availableWeeklyHours: 40 },
    submitPolicy: { default: "auto", dailyCap: 10 },
    // The research gate (PANT-2754) has its own tests: off here.
    researchGate: { applicationsMode: "off" },
    ...extra,
  } as unknown as Config;
}

function submitPage() {
  return createFixtureActuator({
    checkSelectors: true,
    states: {
      form: fixture("application-form"),
      open: fixture("application-form-select-open"),
      filled: fixture("application-form-filled"),
      confirmation: fixture("confirmation"),
    },
    initial: "form",
    transition: (state: string, action: FillAction) => {
      if (state === "form" && action.type === "click" && action.questionId === "question_1004") return "open";
      if (state === "open" && action.type === "click-option") return "form";
      if (state === "form" && action.type === "check") return "filled";
      if (state === "filled" && action.type === "click" && action.selector === SUBMIT) return "confirmation";
      return undefined;
    },
  });
}

function rememberBasicAnswers(now: string) {
  const answers = [
    { topic: "legal-first-name", question: "First Name", answer: "Alex" },
    { topic: "legal-last-name", question: "Last Name", answer: "Rivera" },
    { topic: "work-authorization", question: "Are you legally authorized to work in the United States?", answer: "Yes" },
    { topic: "visa-sponsorship", question: "Will you now or in the future require visa sponsorship?", answer: "No" },
    { topic: "why-example-robotics", question: "Why do you want to work at Example Robotics?", answer: "I have run warehouse automation platforms for six years and want to do it at robot scale." },
    { topic: "salary-expectation", question: "What are your salary expectations in USD? (numbers only)", answer: "$185,000" },
    { topic: "example-robotics-privacy", question: "Candidate privacy I agree to the Example Robotics candidate privacy policy", answer: "Yes" },
  ];
  for (const a of answers) rememberAnswer({ ...a, savedBy: "owner" }, { db, now });
}

describe("empirical LinkedIn defaults & UTC-day reset window", () => {
  it("reserves 3 slots out of 35 hard cap (32 effective) and resets at 00:00 UTC", () => {
    expect(DEFAULT_LINKEDIN_EASY_APPLY_LIMIT).toEqual({
      perDay: 35,
      reserveBuffer: 3,
      resetWindow: "utc-day",
    });
    const config = baseConfig();
    expect(platformDailyCap("linkedin-easy-apply", config)).toBe(32);

    // Record 10 submissions at 23:55 UTC (17:55 CT) on Dec 10.
    for (let i = 1; i <= 10; i += 1) {
      const gig: Gig = {
        sourceId: "src",
        externalId: `li-${i}`,
        title: "Staff Engineer",
        url: `https://www.linkedin.com/jobs/view/${i}`,
      };
      recordScan([{ sourceId: "src", gigs: [gig] }], { db, now: "2026-12-10T23:50:00.000Z" });
      recordApplication(
        { gigKey: `src:li-${i}`, channel: "linkedin-easy-apply", resumeUsed: null, answersUsed: null, confirmation: "ok", submittedAt: "2026-12-10T23:55:00.000Z" },
        { db },
      );
    }

    // At 23:59 UTC same UTC day: 22 remaining.
    expect(remainingToday("linkedin-easy-apply", config, { db, now: "2026-12-10T23:59:00.000Z" })).toBe(22);
    // At 00:00:01 UTC next UTC day: full 32 restored!
    expect(remainingToday("linkedin-easy-apply", config, { db, now: "2026-12-11T00:00:01.000Z" })).toBe(32);
    expect(nextUtcDayResetIso("2026-12-10T23:59:00.000Z")).toBe("2026-12-11T00:00:00.000Z");
  });
});

describe("4x/day slot pacing & unused-budget carryover", () => {
  it("resolves America/Chicago slot indices 1..4 across 08:00, 11:00, 14:00, 17:00 CT", () => {
    const pacing = resolveApplyPacing(baseConfig());
    expect(pacing.slotTimes).toEqual(DEFAULT_APPLY_PACING.slotTimes);
    // Dec 10 is CST (UTC-6): 08:00 CT = 14:00Z, 11:00 CT = 17:00Z, 14:00 CT = 20:00Z, 17:00 CT = 23:00Z.
    expect(resolveSlotIndex("2026-12-10T14:00:00.000Z", "America/Chicago", pacing)).toBe(1);
    expect(resolveSlotIndex("2026-12-10T17:00:00.000Z", "America/Chicago", pacing)).toBe(2);
    expect(resolveSlotIndex("2026-12-10T20:00:00.000Z", "America/Chicago", pacing)).toBe(3);
    expect(resolveSlotIndex("2026-12-10T23:00:00.000Z", "America/Chicago", pacing)).toBe(4);
  });

  it("allocates 8 -> 16 -> 24 -> 32 cumulative targets with carryover and respects carryoverUnused=false", () => {
    const config = baseConfig();
    // Slot 1 (08:00 CT = 14:00Z), 0 used -> budget 8.
    const s1 = computeSlotBudget({ platform: "linkedin-easy-apply", config, now: "2026-12-10T14:00:00.000Z" }, { db });
    expect(s1).toMatchObject({ hardDailyCap: 35, reserveBuffer: 3, effectiveDailyCap: 32, slotIndex: 1, cumulativeTarget: 8, slotBudget: 8 });

    // Suppose only 5 submitted in slot 1 -> slot 2 (11:00 CT = 17:00Z) carries over 3 unused -> 16 - 5 = 11.
    for (let i = 1; i <= 5; i += 1) {
      recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: `s1-${i}`, title: "Staff", url: `https://www.linkedin.com/jobs/view/100${i}` }] }], {
        db,
        now: "2026-12-10T14:05:00.000Z",
      });
      recordApplication(
        { gigKey: `src:s1-${i}`, channel: "linkedin-easy-apply", resumeUsed: null, answersUsed: null, confirmation: "ok", submittedAt: "2026-12-10T14:10:00.000Z" },
        { db },
      );
    }
    const s2Carry = computeSlotBudget({ platform: "linkedin-easy-apply", config, now: "2026-12-10T17:00:00.000Z" }, { db });
    expect(s2Carry).toMatchObject({ usedToday: 5, remainingToday: 27, slotIndex: 2, cumulativeTarget: 16, slotBudget: 11 });

    // With carryoverUnused=false, slot 2 stays capped at basePerSlot (8).
    const noCarryConfig = baseConfig({ apply: { pacing: { carryoverUnused: false } } });
    const s2NoCarry = computeSlotBudget({ platform: "linkedin-easy-apply", config: noCarryConfig, now: "2026-12-10T17:00:00.000Z" }, { db });
    expect(s2NoCarry.slotBudget).toBe(8);

    // With spreadAcrossRuns=false, full remainingToday (27) is available immediately.
    const burstConfig = baseConfig({ apply: { pacing: { spreadAcrossRuns: false } } });
    expect(computeSlotBudget({ platform: "linkedin-easy-apply", config: burstConfig, now: "2026-12-10T17:00:00.000Z" }, { db }).slotBudget).toBe(27);
  });

  it("exposes pacing fields in applyOverview", () => {
    const config = baseConfig();
    enqueueApplication(
      { gigKey: "src:li-ov", platform: "linkedin-easy-apply", url: "https://www.linkedin.com/jobs/view/999", role: "Principal" },
      { db, now: "2026-12-10T14:00:00.000Z" },
    );
    const overview = applyOverview(config, { db, now: "2026-12-10T17:00:00.000Z" });
    expect(overview.platforms).toMatchObject([
      {
        platform: "linkedin-easy-apply",
        dailyCap: 32,
        hardDailyCap: 35,
        reserveBuffer: 3,
        resetWindow: "utc-day",
        runsPerDay: 4,
        slotIndex: 2,
        cumulativeTarget: 16,
        slotBudget: 16,
      },
    ]);
  });
});

describe("freshness + fit ranking and pre-apply rescoring/eviction", () => {
  it("ranks fresh high-fit listings ahead of stale lower-fit listings in nextApplyItem", () => {
    const now = "2026-12-10T15:00:00.000Z";
    const config = baseConfig();
    recordScan(
      [
        {
          sourceId: "src",
          gigs: [
            {
              sourceId: "src",
              externalId: "stale-mid",
              title: "Staff Engineer",
              url: "https://example.test/jobs/stale",
              postedAt: "2026-12-04T15:00:00.000Z", // 6 days old
              tier: "green",
              matchBand: "in-band",
              matchScore: 0.72,
              rate: { min: 240_000, max: 260_000, unit: "year" },
            },
            {
              sourceId: "src",
              externalId: "fresh-high",
              title: "Principal Engineer",
              url: "https://example.test/jobs/fresh",
              postedAt: "2026-12-10T12:00:00.000Z", // 3 hours old
              tier: "green",
              matchBand: "in-band",
              matchScore: 0.9,
              rate: { min: 260_000, max: 280_000, unit: "year" },
            },
          ],
        },
      ],
      { db, now },
    );
    enqueueApplication(
      { gigKey: "src:stale-mid", platform: "greenhouse", url: "https://example.test/jobs/stale", role: "Staff", payTop: 260_000 },
      { db, now: "2026-12-04T16:00:00.000Z" },
    );
    enqueueApplication(
      { gigKey: "src:fresh-high", platform: "greenhouse", url: "https://example.test/jobs/fresh", role: "Principal", payTop: 280_000 },
      { db, now: "2026-12-10T12:30:00.000Z" },
    );

    const claimed = nextApplyItem({ platform: "greenhouse", config, now }, { db });
    expect(claimed.item?.gigKey).toBe("src:fresh-high");

    // Direct score check: fresh role significantly beats 6-day-old role even at equal fit & pay.
    const freshScore = scoreQueueCandidate(
      { payTop: 250_000, hasDraft: false, createdAt: now, needsCheck: false },
      { sourceId: "src", externalId: "a", key: "src:a", title: "Staff", url: "u", firstSeen: now, lastSeen: now, status: "new", outcomeReason: null, outcomeNote: null, unavailableSince: null, reappearedAt: null, postedAt: "2026-12-10T13:00:00.000Z", tier: "green", matchBand: "in-band", matchScore: 0.8 },
      config,
      Date.parse(now),
    );
    const staleScore = scoreQueueCandidate(
      { payTop: 250_000, hasDraft: false, createdAt: "2026-12-04T13:00:00.000Z", needsCheck: false },
      { sourceId: "src", externalId: "b", key: "src:b", title: "Staff", url: "u", firstSeen: "2026-12-04T13:00:00.000Z", lastSeen: now, status: "new", outcomeReason: null, outcomeNote: null, unavailableSince: null, reappearedAt: null, postedAt: "2026-12-04T13:00:00.000Z", tier: "green", matchBand: "in-band", matchScore: 0.8 },
      config,
      Date.parse(now),
    );
    expect(freshScore).toBeGreaterThan(staleScore);
  });

  it("exempts an out-of-band gig only while it holds a level", () => {
    const now = "2026-12-10T15:00:00.000Z";
    const config = baseConfig();
    const url = "https://example.test/exception";
    recordScan([{ sourceId: "src", gigs: [{
      sourceId: "src", externalId: "exception", title: "Staff Engineer", url,
      tier: "green", matchBand: "out-of-band", matchScore: 0.8,
      rate: { min: 110_000, max: 130_000, unit: "year" },
    }] }], { db, now });
    const gigKey = "src:exception";
    enqueueApplication({ gigKey, platform: "example", url, role: "Staff" }, { db, now });
    setPriorityLevel(gigKey, { levelId: "first", reasons: [], source: "manual" }, { db });
    expect(rescoreAndPruneApplyQueue(config, { db, now }).evicted).toEqual([]);
    setPriorityLevel(gigKey, { levelId: null, reasons: [], source: "manual" }, { db });
    expect(rescoreAndPruneApplyQueue(config, { db, now }).evicted[0]?.reason).toContain("out-of-band");
  });

  it.each([
    ["hour", { min: 100, max: 120, unit: "hour" }, 249_600],
    ["month", { min: 15_000, unit: "month" }, 180_000],
    ["year", { min: 200_000, max: 240_000, unit: "year" }, 240_000],
  ] as const)("keeps pay_top a yearly figure for pay posted by the %s, as enqueueing stores it", (_unit, rate, yearly) => {
    const now = "2026-12-10T15:00:00.000Z";
    recordScan([{ sourceId: "src", gigs: [{
      sourceId: "src", externalId: "paid", title: "Staff Engineer", url: "https://example.test/paid", rate,
    }] }], { db, now });
    const stored = enqueueGigForApply("src:paid", { db, now, platform: "example" }).item;
    expect(stored.payTop).toBe(yearly);
    // A row an earlier rescore left with the raw posted figure is corrected.
    db.prepare("UPDATE apply_queue SET pay_top = 120").run();
    rescoreAndPruneApplyQueue(baseConfig(), { db, now });
    expect(getApplyItem(stored.id, { db })?.payTop).toBe(yearly);
    expect(rescoreAndPruneApplyQueue(baseConfig(), { db, now }).updated).toBe(0);
  });

  it("clears pay_top when the posted pay is flagged as unverified, as enqueueing does", () => {
    const now = "2026-12-10T15:00:00.000Z";
    recordScan([{ sourceId: "src", gigs: [{
      sourceId: "src", externalId: "flagged", title: "Staff Engineer", url: "https://example.test/flagged",
      rate: { min: 200_000, max: 240_000, unit: "year" },
    }] }], { db, now });
    const { item } = enqueueGigForApply("src:flagged", { db, now, platform: "example" });
    db.prepare("UPDATE gigs SET comp_anomaly = ? WHERE key = 'src:flagged'").run(JSON.stringify({ status: "flagged-unverified" }));
    rescoreAndPruneApplyQueue(baseConfig(), { db, now });
    expect(getApplyItem(item.id, { db })?.payTop).toBeNull();
  });

  it("keeps the stored pay_top when the gig posts no rate", () => {
    const now = "2026-12-10T15:00:00.000Z";
    const url = "https://example.test/unpaid";
    recordScan([{ sourceId: "src", gigs: [{ sourceId: "src", externalId: "unpaid", title: "Staff Engineer", url }] }], { db, now });
    const { item } = enqueueApplication({ gigKey: "src:unpaid", platform: "example", url, role: "Staff", payTop: 210_000 }, { db, now });
    rescoreAndPruneApplyQueue(baseConfig(), { db, now });
    expect(getApplyItem(item.id, { db })?.payTop).toBe(210_000);
  });

  it.each([
    ["keeps a green gig", "Junior Intern Engineer", "green", undefined, "green", "queued"],
    ["keeps a green gig with blank text", "Junior Intern Engineer", "green", "  ", "green", "queued"],
    ["raises a tier", "Staff Engineer", "yellow", undefined, "green", "queued"],
    ["still judges a gig that has text", "Junior Intern Engineer", "green", "Learn from the team.", "red", "parked"],
  ] as const)("re-tiers from the text, and only upwards without one: %s", (_name, title, stored, description, tier, state) => {
    const now = "2026-12-10T15:00:00.000Z";
    const url = "https://example.test/untold";
    recordScan([{ sourceId: "src", gigs: [{
      sourceId: "src", externalId: "untold", title, url, description, tier: stored, matchBand: "out-of-band",
      rate: { min: 240_000, max: 260_000, unit: "year" },
    }] }], { db, now });
    const { item } = enqueueApplication({ gigKey: "src:untold", platform: "example", url, role: "Staff" }, { db, now });

    rescoreAndPruneApplyQueue(baseConfig(), { db, now });

    expect(getGig("src:untold", { db })).toMatchObject({ tier, matchBand: "in-band" });
    expect(getApplyItem(item.id, { db })?.state).toBe(state);
  });

  it("evicts low-fit, red-tier, out-of-band, closed, and stale items before apply while keeping fresh strong fits and drafted roles", () => {
    const now = "2026-12-10T15:00:00.000Z";
    const oldCreated = "2026-12-01T15:00:00.000Z"; // 9 days in queue (> 7d evictAfterDays)
    const config = baseConfig();
    recordScan(
      [
        {
          sourceId: "src",
          gigs: [
            { sourceId: "src", externalId: "good", title: "Staff Engineer", url: "https://example.test/good", tier: "green", matchBand: "in-band", matchScore: 0.85, rate: { min: 240_000, max: 270_000, unit: "year" } },
            { sourceId: "src", externalId: "red", title: "Junior Intern Engineer", description: "Learn from the team.", url: "https://example.test/red", tier: "green", matchBand: "in-band", matchScore: 0.6, rate: { min: 240_000, max: 260_000, unit: "year" } },
            { sourceId: "src", externalId: "oob", title: "Staff Engineer", url: "https://example.test/oob", tier: "green", matchBand: "in-band", matchScore: 0.7, rate: { min: 110_000, max: 130_000, unit: "year" } },
            { sourceId: "src", externalId: "lowfit", title: "Staff Engineer", url: "https://example.test/lowfit", tier: "green", matchBand: "in-band", matchScore: 0.2, rate: { min: 240_000, max: 260_000, unit: "year" } },
            { sourceId: "src", externalId: "stale", title: "Staff Engineer", url: "https://example.test/stale", tier: "green", matchBand: "in-band", matchScore: 0.55, rate: { min: 240_000, max: 260_000, unit: "year" } },
            { sourceId: "src", externalId: "drafted-stale", title: "Staff Engineer", url: "https://example.test/drafted", tier: "green", matchBand: "in-band", matchScore: 0.55, rate: { min: 240_000, max: 260_000, unit: "year" } },
            { sourceId: "src", externalId: "dismissed", title: "Staff Engineer", url: "https://example.test/dismissed", tier: "green", matchBand: "in-band", matchScore: 0.9, rate: { min: 260_000, max: 280_000, unit: "year" } },
          ],
        },
      ],
      { db, now },
    );
    setStatus("src:dismissed", "archived", { db });
    saveDraft("src:drafted-stale", { coverText: "Custom owner draft", answers: {} }, { db, now: oldCreated });

    const qGood = enqueueApplication({ gigKey: "src:good", platform: "linkedin-easy-apply", url: "https://example.test/good", role: "Staff" }, { db, now }).item;
    const qRed = enqueueApplication({ gigKey: "src:red", platform: "linkedin-easy-apply", url: "https://example.test/red", role: "Junior" }, { db, now }).item;
    const qOob = enqueueApplication({ gigKey: "src:oob", platform: "linkedin-easy-apply", url: "https://example.test/oob", role: "Staff" }, { db, now }).item;
    const qLow = enqueueApplication({ gigKey: "src:lowfit", platform: "linkedin-easy-apply", url: "https://example.test/lowfit", role: "Staff" }, { db, now }).item;
    const qStale = enqueueApplication({ gigKey: "src:stale", platform: "linkedin-easy-apply", url: "https://example.test/stale", role: "Staff" }, { db, now: oldCreated }).item;
    const qDrafted = enqueueApplication({ gigKey: "src:drafted-stale", platform: "linkedin-easy-apply", url: "https://example.test/drafted", role: "Staff" }, { db, now: oldCreated }).item;
    const qDismissed = enqueueApplication({ gigKey: "src:dismissed", platform: "linkedin-easy-apply", url: "https://example.test/dismissed", role: "Staff" }, { db, now }).item;

    for (const id of ["red", "lowfit", "stale", "dismissed"]) {
      setPriorityLevel("src:" + id, { levelId: "first", reasons: [], source: "manual" }, { db });
    }
    const report = rescoreAndPruneApplyQueue(config, { db, now });
    expect(report.evicted.find(e => e.gigKey === "src:red")?.reason).toContain("red");
    expect(report.rescored).toBe(7);
    expect(report.evicted.map((e) => e.gigKey).sort()).toEqual([
      "src:dismissed",
      "src:lowfit",
      "src:oob",
      "src:red",
      "src:stale",
    ]);

    expect(getApplyItem(qGood.id, { db })?.state).toBe("queued");
    expect(getApplyItem(qDrafted.id, { db })?.state).toBe("queued");
    expect(getApplyItem(qDrafted.id, { db })?.hasDraft).toBe(true);
    for (const evictedItem of [qRed, qOob, qLow, qStale, qDismissed]) {
      expect(getApplyItem(evictedItem.id, { db })).toMatchObject({ state: "parked", lastStatus: "skipped" });
    }
  });
});

describe("cleanup keeps gigs that have a place", () => {
  const now = "2026-12-10T15:00:00.000Z";
  const old = "2026-12-01T15:00:00.000Z";
  const KEPT = "kept: red title word, but a core title or keyword also matches";
  const rate = { min: 240_000, max: 260_000, unit: "year" } as const;
  const priorityLevels = [{ id: "first", label: "First" }, { id: "second", label: "Second" }];
  const withLevels = (extra: Partial<Config> = {}) => baseConfig({ apply: { priorityLevels }, ...extra });

  function add(id: string, gig: Partial<Gig> = {}, levelId: string | null = "first", createdAt = now) {
    const url = `https://example.test/${id}`;
    recordScan([{ sourceId: "src", isFullScan: false, gigs: [{ sourceId: "src", externalId: id, title: "Staff Engineer", company: `Example ${id}`, url, tier: "green", matchBand: "in-band", rate, ...gig }] }], { db, now });
    setPriorityLevel(`src:${id}`, { levelId, reasons: [], source: "rule", ...(levelId === null && { cause: "no-rate" }) }, { db });
    return enqueueApplication({ gigKey: `src:${id}`, platform: "example", url, company: `Example ${id}`, role: id }, { db, now: createdAt }).item.id;
  }
  const row = (id: number) => getApplyItem(id, { db })!;
  const clean = (config = withLevels()) => rescoreAndPruneApplyQueue(config, { db, now });
  /** Evicted as it was before the gig had a level. */
  function evicted(id: string, gig: Partial<Gig> = {}, note = "evicted before apply: fit score 0.20 is below minFitScore 0.35", levelId: string | null = "first") {
    const item = add(id, { matchScore: 0.2, ...gig }, levelId);
    db.prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = ? WHERE id = ?").run(note, item);
    return item;
  }

  it("does not evict a gig in a level for low fit or age", () => {
    const ids = [add("lowfit", { matchScore: 0.2 }), add("stale", { matchScore: 0.55 }, "second", old)];
    expect(clean().evicted).toEqual([]);
    expect(ids.map((id) => row(id).state)).toEqual(["queued", "queued"]);
  });

  it("still evicts for low fit and age when the level is not configured, or there is none", () => {
    add("lowfit", { matchScore: 0.2 }, "gone");
    add("stale", { title: "Engineer", description: "Text.", matchScore: 0.55, rate: undefined, employmentType: "full-time" }, null, old);
    expect(clean().evicted.map((e) => [e.gigKey, e.reason]).sort()).toEqual([
      ["src:lowfit", expect.stringContaining("fit score")], ["src:stale", expect.stringContaining("stale in queue")],
    ]);
  });

  it.each([[undefined], [0.7]])("does not evict a good gig for age because its pay is not posted (fit %s)", (matchScore) => {
    const id = add("unposted", { matchScore, rate: undefined, employmentType: "full-time" }, null, old);
    expect(clean().evicted).toEqual([]);
    expect(row(id).state).toBe("queued");
    const back = evicted("aged", { matchScore, rate: undefined, employmentType: "full-time" }, "evicted before apply: stale in queue for 9d (limit 7d)", null);
    db.prepare("UPDATE apply_queue SET created_at = ? WHERE id = ?").run(old, back);
    expect(clean()).toMatchObject({ evicted: [], revived: 1 });
    expect(row(back).state).toBe("queued");
  });

  it.each([["TypeScript Engineer"], ["Engineer"]])("a red tier that comes from the score is low fit, not a red word: %s", (title) => {
    const config = withLevels();
    config.groups[0]!.tierScoring = { kind: "score-threshold", green: 0.7, yellow: 0.4 };
    const id = add("lowscore", { title, description: "Text.", tier: "red", matchScore: 0.2 });
    const unleveled = add("unleveled", { title, description: "Text.", tier: "red", matchScore: 0.2 }, null);
    clean(config);
    expect(getGig("src:lowscore", { db })?.tier).toBe("red");
    expect(row(id)).toMatchObject({ state: "queued", lastNote: null });
    expect(row(unleveled).state).toBe("parked");
  });

  it.each([
    ["a keyword in the title", "Junior TypeScript Engineer", "Learn from the team.", KEPT],
    ["a keyword in the description", "Junior Engineer", "You own distributed systems.", KEPT],
    ["nothing", "Junior Engineer", "Learn from the team.", null],
  ])("a red title word evicts a gig in a level only when nothing else matches: %s", (_name, title, description, note) => {
    const id = add("red", { title, description });
    const { evicted } = clean();
    expect(getGig("src:red", { db })?.tier).toBe("red");
    if (note) expect([evicted, row(id)]).toEqual([[], expect.objectContaining({ state: "queued", lastNote: note })]);
    else {
      expect(evicted[0]?.reason).toContain("red");
      expect(row(id)).toMatchObject({ state: "parked", lastStatus: "skipped" });
    }
    const after = row(id);
    expect(clean()).toMatchObject({ evicted: [], revived: 0 });
    expect(row(id)).toEqual(after);
  });

  it("counts only the core titles and keywords of the gig's own groups", () => {
    const config = withLevels();
    config.groups.push({ ...config.groups[0]!, id: "other", roleArea: { coreTitles: ["Junior Pilot"], keywords: [], redKeywords: [] } });
    const own = add("own", { title: "Junior Pilot", description: "Fly.", matchedGroupIds: ["main", "other"] });
    const others = add("others", { title: "Junior Pilot", description: "Fly.", matchedGroupIds: ["main"] });
    clean(config);
    expect([row(own).state, row(others).state]).toEqual(["queued", "parked"]);
  });

  it.each([[[]], [["gone"]]])("judges a red title word by the source's groups when none of the matched ones exist: %j", (matchedGroupIds) => {
    const evictedId = add("red", { title: "Junior Engineer", description: "Text.", matchedGroupIds });
    const kept = add("kept", { title: "Junior TypeScript Engineer", description: "Text.", matchedGroupIds });
    clean();
    expect(row(evictedId).state).toBe("parked");
    expect(row(kept)).toMatchObject({ state: "queued", lastNote: KEPT });
  });

  it("evicts a gig without a level for a red title word, also with a keyword", () => {
    const id = add("red", { title: "Junior TypeScript Engineer", description: "Text." }, null);
    clean();
    expect(row(id).state).toBe("parked");
  });

  it("drops the note when the title is no longer red, and never hides why a row waits", () => {
    const id = add("red", { title: "Junior TypeScript Engineer", description: "Text." });
    const later = add("later", { title: "Junior TypeScript Engineer", description: "Text." });
    db.prepare("UPDATE apply_queue SET state = 'deferred', not_before = '2026-12-11T00:00:00.000Z', last_note = 'daily limit' WHERE id = ?").run(later);
    clean();
    expect([row(id).lastNote, row(later).lastNote]).toEqual([KEPT, "daily limit"]);
    const config = withLevels();
    config.groups[0]!.roleArea!.redKeywords = [];
    clean(config);
    expect(row(id)).toMatchObject({ state: "queued", lastNote: null });
  });

  it("still evicts a gig in a level below a private floor, closed or unavailable, and does not bring it back", () => {
    const config = withLevels();
    Object.assign(config.groups[0]!.needs.engagementProfiles[0]!, { privateFloor: 200_000 });
    const ids = [add("floor", { rate: { max: 90_000, unit: "year" } }), add("closed"), add("gone")];
    setStatus("src:closed", "ignored", { db });
    db.prepare("UPDATE gigs SET unavailable_since = ? WHERE key = 'src:gone'").run(now);
    expect(clean(config)).toMatchObject({ evicted: [{}, {}, {}], revived: 0 });
    expect(clean(config)).toMatchObject({ evicted: [], revived: 0 });
    expect(ids.map((id) => row(id).state)).toEqual(["parked", "parked", "parked"]);
  });

  it("puts a row evicted for low fit back when its gig has a level, and leaves the others", () => {
    const back = evicted("back");
    const red = evicted("red", { tier: "red", title: "Junior TypeScript Engineer", description: "Text." }, "evicted before apply: gig re-tiered red against current criteria");
    const unposted = evicted("unposted", { rate: undefined, matchScore: 0.8, employmentType: "full-time" }, undefined, null);
    const left = [
      evicted("by-hand", {}, "not a fit"),
      evicted("no-place", { title: "Engineer", description: "Text.", tier: "yellow", rate: undefined }, undefined, null),
      evicted("weak-unposted", { rate: undefined, employmentType: "full-time" }, undefined, null),
      // Its stored band is out of date: no profile takes this type, so cleanup would evict it again.
      evicted("other-type", { rate: undefined, matchScore: 0.8, employmentType: "contract" }, undefined, null),
      evicted("applied"), evicted("closed"), evicted("check"), evicted("turned-down"),
      evicted("submitting"), evicted("submitted"),
    ];
    // Sent, or being sent, with no application on record yet: coming back could apply twice.
    for (const status of ["submitting", "submitted"]) {
      saveDraft(`src:${status}`, { coverText: "Yes.", answers: {} }, { db, now });
      db.prepare("UPDATE application_drafts SET status = ? WHERE gig_key = ?").run(status, `src:${status}`);
    }
    saveDraft("src:back", { coverText: "Yes.", answers: {} }, { db, now });
    saveDraft("src:turned-down", { coverText: "No.", answers: {} }, { db, now });
    setDraftStatus("src:turned-down", "rejected", { db });
    recordApplication({ gigKey: "src:applied", channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: now }, { db });
    db.prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = 'evicted before apply: x' WHERE gig_key = 'src:applied'").run();
    setStatus("src:applied", "new", { db });
    setStatus("src:closed", "ignored", { db });
    db.prepare("UPDATE apply_queue SET needs_check = 1 WHERE gig_key = 'src:check'").run();

    expect(clean()).toMatchObject({ evicted: [], revived: 3 });
    for (const id of [back, unposted]) expect(row(id)).toMatchObject({ state: "queued", lastStatus: null, lastNote: "back in the queue: the gig has a position now" });
    expect(row(back).hasDraft).toBe(true);
    expect(row(red)).toMatchObject({ state: "queued", lastStatus: null, lastNote: KEPT });
    expect(left.map((id) => row(id).state)).toEqual(left.map(() => "parked"));
    expect(clean()).toMatchObject({ evicted: [], revived: 0 });
  });

  it("says in the daily summary how many rows came back", async () => {
    evicted("back");
    const config = withLevels({ apply: { priorityLevels, rateLimits: { example: { perDay: 0 } } } });
    await runDailyApply({ db, timezone: "UTC", now: () => now, paced: true, slotIndex: 1, config: () => config });
    expect(listIssues({ open: true }, { db }).map((i) => i.message)).toEqual([expect.stringContaining("Back in the queue: 1.")]);
  });

  it("puts back one row of a gig that was queued on two platforms", () => {
    evicted("twice");
    enqueueApplication({ gigKey: "src:twice", platform: "other", url: "https://example.test/twice", role: "twice" }, { db, now });
    db.prepare("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = 'evicted before apply: x'").run();
    expect(clean().revived).toBe(1);
    expect(listApplyQueue({ state: "queued" }, { db })).toHaveLength(1);
  });

  it("evicts and revives nothing new without levels", () => {
    const config = baseConfig();
    const parked = evicted("evicted");
    add("lowfit", { matchScore: 0.2 });
    add("red", { title: "Junior TypeScript Engineer", description: "Text." });
    const report = clean(config);
    expect(report.evicted.map((e) => e.gigKey).sort()).toEqual(["src:lowfit", "src:red"]);
    expect(report.revived).toBe(0);
    expect(row(parked)).toMatchObject({ state: "parked", lastStatus: "skipped" });
  });
});

describe("paced runDailyApply & scheduler cycle ordering", () => {
  it.each([false, true])("rechecks platform heads and slot allowances after each send (kill after first: %s)", async (kill) => {
    const now = "2026-12-10T14:00:00.000Z";
    rememberBasicAnswers(now);
    const cfg = baseConfig({
      apply: {
        priorityLevels: ["first", "second", "third"].map(id => ({ id, label: id, unbanded: "include" as const })),
        pacing: { runsPerDay: 2, spreadAcrossRuns: true, carryoverUnused: false },
        rateLimits: { alpha: { perDay: 4 }, beta: { perDay: 2 } },
      },
    });
    // Insert beta first. Its second item must wait for another slot.
    const rows = [["beta", "second"], ["alpha", "third"], ["alpha", "first"], ["beta", "second"], ["alpha", "third"]] as const;
    const gigs: Gig[] = rows.map((_, i) => ({
      sourceId: "src", externalId: String(i), title: "Staff Engineer", company: "Example " + i,
      url: "https://job-boards.greenhouse.io/examplerobotics/jobs/400000" + i,
      tier: "green", matchBand: "in-band", matchScore: 0.85, rate: { min: 180_000, max: 185_000, unit: "year" },
    }));
    recordScan([{ sourceId: "src", gigs }], { db, now });
    rows.forEach(([platform, levelId], i) => {
      const key = "src:" + i;
      setPriorityLevel(key, { levelId, reasons: [], source: "manual" }, { db });
      saveDraft(key, { coverText: "Dear hiring team, I am excited to apply for this staff engineering role.", answers: {} }, { db, now });
      enqueueGigForApply(key, { db, now, platform });
    });
    const snapshot = () => db.prepare("SELECT * FROM apply_queue ORDER BY id").all();
    const before = snapshot();
    expect(peekNextApplyItem({ platform: "alpha", config: cfg, now }, { db })?.item.gigKey).toBe("src:2");
    expect(snapshot()).toEqual(before);

    await runDailyApply({
      db, timezone: "UTC", now: () => now, paced: true, slotIndex: 1,
      config: () => kill && listApplyQueue({ state: "done" }, { db }).length
        ? { ...cfg, autoFire: { killSwitch: true, rules: [] } } : cfg,
      openActuator: () => submitPage(), settle: { attempts: 1, delayMs: 0 },
    });
    const attempts = db.prepare("SELECT gig_key, status FROM apply_attempts ORDER BY id").all();
    expect(attempts).toEqual((kill ? ["src:2"] : ["src:2", "src:0", "src:1"])
      .map(gig_key => ({ gig_key, status: "submitted" })));
    expect(listApplyQueue({ state: "queued" }, { db }).every(item => item.attempts === 0)).toBe(true);
  });

  it("counts closed rows apart from deferred ones in the daily summary", async () => {
    const now = "2026-12-10T14:00:00.000Z";
    const ids = ["archived", "gone", "check", "waiting"];
    const gigs: Gig[] = ids.map((id) => ({
      sourceId: "src", externalId: id, title: "Staff Engineer", company: "Example " + id, url: "https://example.test/jobs/" + id,
    }));
    recordScan([{ sourceId: "src", gigs }], { db, now });
    // Held back until tomorrow, so the run hands out nothing.
    for (const id of ids) {
      enqueueApplication({ gigKey: "src:" + id, platform: "alpha", url: "https://example.test/jobs/" + id, role: "Staff Engineer",
        notBefore: "2026-12-11T14:00:00.000Z" }, { db, now });
    }
    setStatus("src:archived", "archived", { db });
    setStatus("src:check", "archived", { db });
    db.prepare("UPDATE gigs SET unavailable_since = ? WHERE key = 'src:gone'").run(now);
    db.prepare("UPDATE apply_queue SET needs_check = 1 WHERE gig_key = 'src:check'").run();

    // No pacing or ranking: nothing parks the closed rows.
    await runDailyApply({ db, timezone: "UTC", now: () => now, config: () => baseConfig(), openActuator: () => submitPage() });
    const [issue] = listIssues({}, { db });
    expect(issue?.context).toMatchObject({ submitted: 0, deferred: 2, closed: 2 });
    expect(issue?.message).toContain("Deferred: 2. Closed: 2.");
    expect(listApplyQueue({ state: "queued" }, { db })).toHaveLength(4);
  });

  it("paces submissions across 4 daily slots (2 per slot out of 8 effective) and evicts weak items before draining", async () => {
    const cfg = baseConfig({
      apply: {
        rateLimits: { greenhouse: { perDay: 10, reserveBuffer: 2, resetWindow: "utc-day" } }, // effective = 8 -> 2/slot across 4 slots
        pacing: { runsPerDay: 4, spreadAcrossRuns: true, carryoverUnused: true, slotTimes: ["08:00", "11:00", "14:00", "17:00"] },
      },
    });
    const t1 = "2026-12-10T14:00:00.000Z"; // 08:00 CT (slot 1)
    const t2 = "2026-12-10T17:00:00.000Z"; // 11:00 CT (slot 2)
    rememberBasicAnswers(t1);

    const gigs: Gig[] = [];
    for (let i = 1; i <= 5; i += 1) {
      gigs.push({
        sourceId: "src",
        externalId: `g-${i}`,
        title: "Staff Engineer",
        company: `Co ${i}`,
        url: `https://job-boards.greenhouse.io/examplerobotics/jobs/400000${i}`,
        tier: "green",
        matchBand: "in-band",
        matchScore: 0.8,
        rate: { min: 180_000, max: 185_000, unit: "year" },
      });
    }
    gigs.push({
      sourceId: "src",
      externalId: "g-bad",
      title: "Junior Intern Engineer",
      company: "Bad Co",
      description: "Learn from the team.",
      url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4999999",
      tier: "green",
      matchBand: "in-band",
      matchScore: 0.6,
      rate: { min: 240_000, max: 270_000, unit: "year" },
    });
    recordScan([{ sourceId: "src", gigs }], { db, now: t1 });
    for (const g of gigs) {
      if (g.externalId !== "g-bad") {
        saveDraft(`src:${g.externalId}`, { coverText: "Dear hiring team, I am excited to apply for this staff engineering role.", answers: {} }, { db, now: t1 });
      }
      enqueueGigForApply(`src:${g.externalId}`, { db, now: t1 });
    }

    // Slot 1: evicts g-bad, submits 2 out of 5 queued (leaves 3 queued).
    await runDailyApply({
      db,
      timezone: "America/Chicago",
      config: () => cfg,
      now: () => t1,
      paced: true,
      openActuator: () => submitPage(),
      settle: { attempts: 1, delayMs: 0 },
    });
    expect(listApplyQueue({ state: "done" }, { db })).toHaveLength(2);
    expect(listApplyQueue({ state: "queued" }, { db })).toHaveLength(3);
    expect(listApplyQueue({ state: "parked" }, { db })).toHaveLength(1);

    // Re-running slot 1 is a no-op (durable per-slot claim).
    await runDailyApply({
      db,
      timezone: "America/Chicago",
      config: () => cfg,
      now: () => "2026-12-10T14:30:00.000Z",
      paced: true,
      openActuator: () => submitPage(),
      settle: { attempts: 1, delayMs: 0 },
    });
    expect(listApplyQueue({ state: "done" }, { db })).toHaveLength(2);

    // Slot 2 (11:00 CT): submits 2 more (cumulative 4/8, leaves 1 queued).
    await runDailyApply({
      db,
      timezone: "America/Chicago",
      config: () => cfg,
      now: () => t2,
      paced: true,
      openActuator: () => submitPage(),
      settle: { attempts: 1, delayMs: 0 },
    });
    expect(listApplyQueue({ state: "done" }, { db })).toHaveLength(4);
    expect(listApplyQueue({ state: "queued" }, { db })).toHaveLength(1);
  });

  it("runs scan -> auto-draft -> paced apply in strict order inside startScheduler when runAfterScan is true", async () => {
    const order: string[] = [];
    const cfg = baseConfig({
      schedule: "0 8,11,14,17 * * *",
      autoDraftOnScan: false,
      apply: {
        pacing: { runsPerDay: 4, runAfterScan: true, slotTimes: ["08:00", "11:00", "14:00", "17:00"] },
      },
    });

    let scheduledJob: { trigger: () => Promise<void> } | undefined;
    const handle = startScheduler({
      loadConfigFn: () => cfg,
      now: () => Date.parse("2026-12-10T14:00:00.000Z"),
      runRadarFn: (async () => {
        order.push("scan");
        return { results: [], passed: [], errors: [], newlyInsertedKeys: [] };
      }) as never,
      runDailyApplyFn: async (opts) => {
        order.push(opts.paced ? "paced-apply" : "unpaced-apply");
      },
      onScheduled: (job) => {
        scheduledJob = job;
      },
    });
    try {
      await scheduledJob!.trigger();
      expect(order).toEqual(["scan", "paced-apply"]);
    } finally {
      handle.stop();
    }
  });

  it("fires standalone paced slots across the day when runAfterScan is false", async () => {
    const cfg = baseConfig({
      apply: {
        pacing: { runsPerDay: 4, runAfterScan: false, slotTimes: ["08:00", "11:00", "14:00", "17:00"] },
      },
    });
    const calls: Array<{ slotIndex?: number; slotKey?: string }> = [];
    let nowMs = Date.parse("2026-12-10T13:59:00.000Z"); // 07:59 CT (before slot 1)
    const handle = startScheduler({
      loadConfigFn: () => cfg,
      now: () => nowMs,
      runDailyApplyFn: async (opts) => {
        calls.push({ slotIndex: opts.slotIndex, slotKey: opts.slotKey });
      },
    });
    try {
      const job = handle.getDailyApplyJob()!;
      await job.trigger();
      expect(calls).toEqual([]);

      nowMs = Date.parse("2026-12-10T14:00:00.000Z"); // 08:00 CT -> slot 1
      await job.trigger();
      await job.trigger(); // deduped
      nowMs = Date.parse("2026-12-10T17:00:00.000Z"); // 11:00 CT -> slot 2
      await job.trigger();
      nowMs = Date.parse("2026-12-10T20:00:00.000Z"); // 14:00 CT -> slot 3
      await job.trigger();
      nowMs = Date.parse("2026-12-10T23:00:00.000Z"); // 17:00 CT -> slot 4
      await job.trigger();

      expect(calls).toEqual([
        { slotIndex: 1, slotKey: "2026-12-10#slot-1" },
        { slotIndex: 2, slotKey: "2026-12-10#slot-2" },
        { slotIndex: 3, slotKey: "2026-12-10#slot-3" },
        { slotIndex: 4, slotKey: "2026-12-10#slot-4" },
      ]);
    } finally {
      handle.stop();
    }
  });
});
