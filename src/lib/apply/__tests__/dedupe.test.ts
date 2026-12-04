// Cross-channel dedupe (PANT-1864): the same role at the same company is
// one application, whichever board or channel it was found on.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordApplication } from "../../store/applications.js";
import { finishApplyAttempt, startApplyAttempt } from "../../store/apply-attempts.js";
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
    "Staff Engineer, Remote, United States",
    "Staff Engineer | Hybrid",
    "Staff Engineer [Remote]",
    "Staff Engineer Remote",
    "Staff Engineer Remote US",
    "Staff Engineer - U.S. Remote",
    "Staff Engineer (On-site)",
    "Staff Engineer - Contract",
    "Staff Engineer (Full-Time)",
    "Staff Engineer, Part Time, Remote",
    "Remote - Staff Engineer",
    "Staff Engineer (m/f/d)",
  ])("drops a trailer that only says how or where the work is done: %s", (role) => {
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

  // A false duplicate silently drops a real role, so anything that could be
  // a different job must keep its own key.
  it.each([
    ["Software Engineer (Backend)", "Software Engineer (Frontend)"],
    ["Engineer [Team A]", "Engineer [Team B]"],
    ["Account Executive - EMEA", "Account Executive - APAC"],
    ["Sales Manager, North America", "Sales Manager, Europe"],
    ["VP Sales EMEA", "VP Sales APAC"],
    ["Head of EMEA", "Head of APAC"],
    ["Account Executive - EMEA (Remote)", "Account Executive - APAC (Remote)"],
    ["VP Sales EMEA Remote", "VP Sales APAC Remote"],
    ["C++ Engineer", "C# Engineer"],
    ["C Engineer", "C++ Engineer"],
    [".NET Developer", "Developer"],
    ["Инженер-программист", "Менеджер по продажам"],
    ["ソフトウェアエンジニア", "プロダクトマネージャー"],
    ["Staff Engineer (Backend)", "Staff Engineer"],
  ])("%s and %s are different roles", (a, b) => {
    const keyA = companyRoleKey("Example Robotics", a);
    const keyB = companyRoleKey("Example Robotics", b);
    expect(keyA).not.toBeNull();
    expect(keyB).not.toBeNull();
    expect(keyA).not.toBe(keyB);
  });

  it("keeps the symbols inside a word and words in any script", () => {
    expect(companyRoleKey("Example Robotics", "Senior C++ Engineer")).toBe("example robotics|senior c++ engineer");
    expect(companyRoleKey("Example Robotics", "Node.js Developer")).toBe("example robotics|node.js developer");
    expect(companyRoleKey("Пример Роботикс", "Инженер")).toBe("пример роботикс|инженер");
    expect(companyRoleKey("株式会社サンプル", "エンジニア")).toBe("株式会社サンプル|エンジニア");
    expect(companyRoleKey("Société Exemple", "Ingénieur")).toBe("societe exemple|ingenieur");
  });

  it("does not leave a dangling joining word after dropping a legal suffix", () => {
    expect(companyRoleKey("Eli Lilly and Company", "Staff Engineer")).toBe("eli lilly|staff engineer");
    expect(companyRoleKey("Eli Lilly & Co.", "Staff Engineer")).toBe(companyRoleKey("Eli Lilly", "Staff Engineer"));
    expect(companyRoleKey("Example and Sons", "Staff Engineer")).toBe("example and sons|staff engineer");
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
      queueId: null,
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

  it("an application already recorded for this very gig is a duplicate, whatever the channel and even with no company", () => {
    const key = seedGig("board-a", "1", "Staff Engineer", undefined);
    applied(key, "manual");
    expect(findDuplicateApplication({ gigKey: key, company: null, role: "Staff Engineer" }, { db })).toMatchObject({
      gigKey: key,
      channel: "manual",
      inFlight: false,
    });
  });

  it("an earlier attempt on this very gig that ended submitted is a duplicate", () => {
    const attemptId = startApplyAttempt({ gigKey: "board-a:1", platform: "greenhouse" }, { db, now: "2026-03-02T10:00:00.000Z" });
    expect(findDuplicateApplication({ gigKey: "board-a:1", company: "Example Robotics", role: "Staff Engineer" }, { db })).toBeNull(); // still running
    finishApplyAttempt(attemptId, { status: "submitted", confirmation: "Application received" }, { db, now: "2026-03-02T10:05:00.000Z" });
    expect(findDuplicateApplication({ gigKey: "board-a:1", company: "Example Robotics", role: "Staff Engineer" }, { db })).toEqual({
      gigKey: "board-a:1",
      channel: "greenhouse",
      title: "Staff Engineer",
      company: "Example Robotics",
      submittedAt: "2026-03-02T10:05:00.000Z",
      inFlight: false,
      queueId: null,
    });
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
        queueId: other.id,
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
        queueId: sent.id,
      });
    });

    it("a copy that is filled and waiting to be sent counts as in flight", () => {
      const other = queue("board-a:1", "lever", "Example Robotics", "Staff Engineer");
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:00.000Z" }, { db });
      completeApplyItem(other.id, { status: "filled" }, { db, now: "2026-03-02T10:05:00.000Z" });
      expect(findDuplicateApplication(mine, { db })).toMatchObject({ gigKey: "board-a:1", channel: "lever", inFlight: true, submittedAt: null, queueId: other.id });
    });

    it("the same gig queued on two platforms: once one is submitted, the other is a duplicate", () => {
      const viaGreenhouse = queue("src:20", "greenhouse", "Example Robotics", "Staff Engineer");
      const viaLinkedIn = queue("src:20", "linkedin-easy-apply", "Example Robotics", "Staff Engineer");
      claimNextApplyItem({ platform: "greenhouse", lane: "lane-1", now: "2026-03-02T10:00:00.000Z" }, { db });
      // The lane holding the greenhouse row does not see itself.
      expect(findDuplicateApplication({ ...mine, gigKey: "src:20", queueId: viaGreenhouse.id }, { db })).toBeNull();
      completeApplyItem(viaGreenhouse.id, { status: "submitted" }, { db, now: "2026-03-02T10:05:00.000Z" });

      const claimed = claimNextApplyItem({ platform: "linkedin-easy-apply", lane: "lane-2", now: "2026-03-02T11:00:00.000Z" }, { db });
      expect(claimed?.id).toBe(viaLinkedIn.id);
      expect(findDuplicateApplication({ ...mine, gigKey: "src:20", queueId: viaLinkedIn.id }, { db })).toMatchObject({
        gigKey: "src:20",
        channel: "greenhouse",
        inFlight: false,
        queueId: viaGreenhouse.id,
      });
    });

    it("the same gig on two platforms is caught even when its company is unknown", () => {
      const first = queue("src:20", "greenhouse", null, "Staff Engineer");
      const second = queue("src:20", "lever", null, "Staff Engineer");
      claimNextApplyItem({ platform: "greenhouse", now: "2026-03-02T10:00:00.000Z" }, { db });
      completeApplyItem(first.id, { status: "submitted" }, { db, now: "2026-03-02T10:05:00.000Z" });
      expect(findDuplicateApplication({ gigKey: "src:20", company: null, role: "Staff Engineer", queueId: second.id }, { db })?.queueId).toBe(first.id);
    });

    it("without a queueId, the caller's own running row is not its own duplicate", () => {
      queue(mine.gigKey, "lever", mine.company, mine.role);
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:00.000Z" }, { db });
      expect(findDuplicateApplication(mine, { db })).toBeNull();
    });

    it("of two lanes running the same role at once, only the one that claimed later sees a duplicate", () => {
      const other = queue("board-a:1", "lever", "Example Robotics", "Staff Engineer");
      const own = queue(mine.gigKey, "ashby", mine.company, mine.role);
      claimNextApplyItem({ platform: "ashby", now: "2026-03-02T10:00:00.000Z" }, { db }); // mine, first
      claimNextApplyItem({ platform: "lever", now: "2026-03-02T10:00:30.000Z" }, { db });

      expect(findDuplicateApplication({ ...mine, queueId: own.id }, { db })).toBeNull();
      expect(findDuplicateApplication(mine, { db })).toBeNull();
      expect(findDuplicateApplication({ gigKey: "board-a:1", company: "Example Robotics", role: "Staff Engineer", queueId: other.id }, { db })).toMatchObject({
        gigKey: mine.gigKey,
        channel: "ashby",
        inFlight: true,
        queueId: own.id,
      });
    });
  });
});
