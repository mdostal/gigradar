// Cross-channel dedupe (PANT-1864): the same role at the same company is
// one application, whichever board or channel it was found on.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordApplication } from "../../store/applications.js";
import { claimNextApplyItem, completeApplyItem, enqueueApplication } from "../../store/apply-queue.js";
import { closeDb, getDb } from "../../store/db.js";
import { recordScan } from "../../store/gigs.js";
import type { Gig } from "../../types.js";
import { companyRoleKey, findDuplicateApplication } from "../dedupe.js";

describe("companyRoleKey", () => {
  const base = companyRoleKey("Example Robotics", "Staff Engineer");

  it("is the normalised company and role", () => {
    expect(base).toBe("example robotics|staff engineer");
  });

  it.each([
    ["Example Robotics, Inc.", "Staff Engineer"],
    ["EXAMPLE ROBOTICS LLC", "staff  engineer"],
    ["Example Robotics Ltd.", "Staff Engineer"],
    ["Example Robotics GmbH", "Staff Engineer"],
    ["Example Robotics Corp", "Staff Engineer"],
    ["Example Robotics Co.", "Staff Engineer"],
    ["Example Robotics PLC", "Staff Engineer"],
    ["Example Robotics, L.L.C.", "Staff Engineer"],
    ["The Example Robotics Company", "Staff Engineer"],
    ["Example Robotics Co., Ltd.", "Staff Engineer"],
    ["Example-Robotics", "Staff-Engineer"],
    ["  Example   Robotics  ", "Staff Engineer."],
    ["Example Robotics (YC S21)", "Staff Engineer"],
  ])("ignores case, punctuation, spacing and legal suffixes: %s / %s", (company, role) => {
    expect(companyRoleKey(company, role)).toBe(base);
  });

  it.each([
    "Staff Engineer (Remote, US)",
    "Staff Engineer - Remote",
    "Staff Engineer – Remote (EMEA)",
    "Staff Engineer, Remote",
    "Staff Engineer | Hybrid",
    "Staff Engineer [Remote]",
    "Staff Engineer Remote",
    "Staff Engineer - U.S. Remote",
    "Remote - Staff Engineer",
    "Staff Engineer (m/f/d)",
  ])("drops bracketed trailers and location or remote suffixes: %s", (role) => {
    expect(companyRoleKey("Example Robotics", role)).toBe(base);
  });

  it("keeps seniority: a Senior Engineer and a Staff Engineer are different roles", () => {
    expect(companyRoleKey("Example Robotics", "Senior Engineer")).not.toBe(companyRoleKey("Example Robotics", "Staff Engineer"));
    expect(companyRoleKey("Example Robotics", "Engineer")).not.toBe(companyRoleKey("Example Robotics", "Staff Engineer"));
    expect(companyRoleKey("Example Robotics", "Sr. Software Engineer")).toBe(companyRoleKey("Example Robotics", "Senior Software Engineer"));
  });

  it("keeps a trailer that names a different job", () => {
    expect(companyRoleKey("Example Robotics", "Staff Engineer - Platform")).not.toBe(base);
    expect(companyRoleKey("Example Robotics", "Staff Engineer, Payments")).not.toBe(base);
    expect(companyRoleKey("Example Robotics", "Remote Sensing Engineer")).toBe("example robotics|remote sensing engineer");
  });

  it("treats hyphenation and ampersands as spelling, not as different roles", () => {
    expect(companyRoleKey("Example & Sons", "Full-Stack Engineer")).toBe(companyRoleKey("Example and Sons", "Full Stack Engineer"));
  });

  it("different companies never share a key", () => {
    expect(companyRoleKey("Example Robotics", "Staff Engineer")).not.toBe(companyRoleKey("Example Logistics", "Staff Engineer"));
  });

  it("has no key without a company or without a role", () => {
    expect(companyRoleKey(null, "Staff Engineer")).toBeNull();
    expect(companyRoleKey("  ", "Staff Engineer")).toBeNull();
    expect(companyRoleKey("Example Robotics", "")).toBeNull();
    expect(companyRoleKey("Example Robotics", undefined)).toBeNull();
  });

  it("a name that is only a legal suffix or a location is kept rather than emptied", () => {
    expect(companyRoleKey("Co", "Remote")).toBe("co|remote");
  });
});

describe("findDuplicateApplication", () => {
  let tmpDir: string;
  let db: DatabaseSync;
  const T0 = "2026-03-02T09:00:00.000Z";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-dedupe-test-"));
    db = getDb({ path: path.join(tmpDir, "gigs.db") });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedGig(sourceId: string, externalId: string, title: string, company: string | undefined): string {
    const gig: Gig = { sourceId, externalId, title, company, url: `https://example.test/${sourceId}/${externalId}` };
    recordScan([{ sourceId, gigs: [gig] }], { db, now: T0 });
    return `${sourceId}:${externalId}`;
  }

  function applied(gigKey: string, channel: string, submittedAt = "2026-03-03T10:00:00.000Z") {
    recordApplication({ gigKey, channel, resumeUsed: null, answersUsed: null, confirmation: null, submittedAt }, { db });
  }

  function queue(gigKey: string, platform: string, company: string | null, role: string) {
    return enqueueApplication({ gigKey, platform, url: `https://example.test/q/${gigKey}`, company, role }, { db, now: T0 }).item;
  }

  it("finds the same role already applied to through another source", () => {
    const first = seedGig("board-a", "1", "Staff Engineer", "Example Robotics, Inc.");
    const second = seedGig("board-b", "77", "Staff Engineer (Remote, US)", "Example Robotics");
    applied(first, "greenhouse");

    expect(findDuplicateApplication({ gigKey: second, company: "Example Robotics", role: "Staff Engineer (Remote, US)" }, { db })).toEqual({
      gigKey: first,
      channel: "greenhouse",
      title: "Staff Engineer",
      company: "Example Robotics, Inc.",
      submittedAt: "2026-03-03T10:00:00.000Z",
      inFlight: false,
    });
  });

  it("counts an application the person recorded by hand", () => {
    const byHand = seedGig("board-a", "1", "Staff Engineer - Remote", "Example Robotics LLC");
    applied(byHand, "manual");
    const match = findDuplicateApplication({ gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" }, { db });
    expect(match).toMatchObject({ gigKey: byHand, channel: "manual" });
  });

  it("a different role at the same company is not a duplicate", () => {
    applied(seedGig("board-a", "1", "Senior Engineer", "Example Robotics"), "lever");
    expect(findDuplicateApplication({ gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" }, { db })).toBeNull();
  });

  it("the same role at a different company is not a duplicate", () => {
    applied(seedGig("board-a", "1", "Staff Engineer", "Example Logistics"), "lever");
    expect(findDuplicateApplication({ gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" }, { db })).toBeNull();
  });

  it("never matches on the role alone when a company is unknown", () => {
    applied(seedGig("board-a", "1", "Staff Engineer", undefined), "lever");
    expect(findDuplicateApplication({ gigKey: "board-b:77", company: null, role: "Staff Engineer" }, { db })).toBeNull();
    expect(findDuplicateApplication({ gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" }, { db })).toBeNull();
  });

  it("the gig's own application is not a duplicate of itself", () => {
    const key = seedGig("board-a", "1", "Staff Engineer", "Example Robotics");
    applied(key, "lever");
    expect(findDuplicateApplication({ gigKey: key, company: "Example Robotics", role: "Staff Engineer" }, { db })).toBeNull();
  });

  it("names the earliest application when there are several", () => {
    const later = seedGig("board-a", "1", "Staff Engineer", "Example Robotics");
    const earlier = seedGig("board-c", "5", "Staff Engineer", "Example Robotics");
    applied(later, "lever", "2026-03-05T10:00:00.000Z");
    applied(earlier, "ashby", "2026-03-04T10:00:00.000Z");
    expect(findDuplicateApplication({ gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" }, { db })?.gigKey).toBe(earlier);
  });

  describe("queue items", () => {
    const mine = { gigKey: "board-b:77", company: "Example Robotics", role: "Staff Engineer" };

    it("an item another lane is applying to right now is a duplicate", () => {
      const other = queue("board-a:1", "lever", "Example Robotics Inc", "Staff Engineer - Remote");
      expect(findDuplicateApplication(mine, { db })).toBeNull(); // only queued so far
      claimNextApplyItem({ platform: "lever", lane: "lane-1", now: "2026-03-02T10:00:00.000Z" }, { db });
      expect(findDuplicateApplication(mine, { db })).toEqual({
        gigKey: other.gigKey,
        channel: "lever",
        title: "Staff Engineer - Remote",
        company: "Example Robotics Inc",
        submittedAt: null,
        inFlight: true,
      });
    });

    it("an item the queue already submitted is a duplicate; one that ended any other way is not", () => {
      const other = queue("board-a:1", "lever", "Example Robotics", "Staff Engineer");
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:00.000Z" }, { db });
      completeApplyItem(other.id, { status: "closed" }, { db, now: "2026-03-02T10:05:00.000Z" });
      expect(findDuplicateApplication(mine, { db })).toBeNull();

      const sent = queue("board-c:5", "ashby", "Example Robotics", "Staff Engineer");
      claimNextApplyItem({ platform: "ashby", now: "2026-03-02T11:00:00.000Z" }, { db });
      completeApplyItem(sent.id, { status: "submitted" }, { db, now: "2026-03-02T11:05:00.000Z" });
      expect(findDuplicateApplication(mine, { db })).toMatchObject({
        gigKey: "board-c:5",
        channel: "ashby",
        submittedAt: "2026-03-02T11:05:00.000Z",
        inFlight: false,
      });
    });

    it("the same gig queued on another platform is not its own duplicate", () => {
      queue(mine.gigKey, "lever", mine.company, mine.role);
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:00.000Z" }, { db });
      expect(findDuplicateApplication(mine, { db })).toBeNull();
    });

    it("of two lanes running the same role at once, only the one that claimed later sees a duplicate", () => {
      queue("board-a:1", "lever", "Example Robotics", "Staff Engineer");
      queue(mine.gigKey, "ashby", mine.company, mine.role);
      claimNextApplyItem({ platform: "ashby", now: "2026-03-02T10:00:00.000Z" }, { db }); // mine, first
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:30.000Z" }, { db });

      expect(findDuplicateApplication(mine, { db })).toBeNull();
      expect(findDuplicateApplication({ gigKey: "board-a:1", company: "Example Robotics", role: "Staff Engineer" }, { db })).toMatchObject({
        gigKey: mine.gigKey,
        channel: "ashby",
        inFlight: true,
      });
    });
  });
});
