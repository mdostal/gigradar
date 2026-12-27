// #700 rework: a posting whose own page said closed opens again only after a
// reading of that page. Every case runs the real source code on stored pages
// and stores its result with recordScan(). Listings here are invented; the
// FractionalJobs detail pages are the repository's fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateSubmitFit } from "../../apply/autofire.js";
import { rescoreAndPruneApplyQueue } from "../../apply/pacing.js";
import { claimNextApplyItem, enqueueApplication, listApplyQueue } from "../../store/apply-queue.js";
import { recordApplication } from "../../store/applications.js";
import { getGig, recordScan, setStatus } from "../../store/gigs.js";
import { closeDb, getDb } from "../../store/db.js";
import type { Config, Gig, Profile } from "../../types.js";
import { fractionalJobsSource } from "../fractionaljobs.js";
import { MAX_REPOST_DETAILS } from "../linkedin-repost.js";
import { linkedinSource } from "../linkedin.js";

// The sources read the shared connection, so the temp database is set by env.
const temp = { db: () => getDb() };
let tmpDir: string;
const fixture = (name: string) => fs.readFileSync(fileURLToPath(new URL(path.join("./fixtures", name), import.meta.url)), "utf8");
const profile: Profile = { name: "t", roles: [], skills: [], timezone: "UTC" };
const config = { profile: {}, sources: [], groups: [], submitPolicy: { mode: "auto" } } as unknown as Config;
const T = (day: number) => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const response = (body: string, ok = true) =>
  ({ ok, status: ok ? 200 : 500, statusText: ok ? "OK" : "Error", text: async () => body }) as unknown as Response;

/** What a listing's own page answers: a stored page, or undefined for a page that fails to load. */
let pages: Map<string, string | undefined>;
let read: string[];
beforeEach(() => {
  pages = new Map();
  read = [];
  closeDb();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-closed-page-reopen-test-"));
  vi.stubEnv("GIGRADAR_DB_PATH", path.join(tmpDir, "gigs.db"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  closeDb();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const sqlSet = (sql: string, ...params: (string | null)[]) => temp.db().prepare(sql).run(...params);
const stored = (key: string) => getGig(key, { db: temp.db() })!;

// --- FractionalJobs -------------------------------------------------------
const CLOSED = fixture("fractionaljobs-job-detail-closed.html");
const OPEN = fixture("fractionaljobs-job-detail-open.html");
const fjKey = (slug: string) => `fractionaljobs:${slug}`;
const fjCard = (slug: string) => `<div role="listitem" class="job-item w-dyn-item"><h3>Example Co</h3><h3> - </h3><h3>Role ${slug}</h3><a href="/jobs/${slug}" target="_blank" class="job-item_link-to-job w-inline-block"></a></div>`;

/** One full scan of a FractionalJobs list holding `slugs`; returns the pages it read. */
async function fjScan(slugs: string[], day: number): Promise<string[]> {
  read = [];
  vi.stubGlobal("fetch", async (url: string | URL) => {
    if (String(url).endsWith("/talent")) return response(`<div id="live-jobs">${slugs.map(fjCard).join("")}</div>`);
    const slug = String(url).split("/jobs/")[1]!;
    read.push(slug);
    const page = pages.get(slug);
    return page === undefined ? response("", false) : response(page);
  });
  const fetched = await fractionalJobsSource.fetch({ id: "fractionaljobs", enabled: true }, profile);
  const gigs = fetched.map((gig) => ({ ...gig, tier: "green" as const })); // the runner's part
  recordScan([{ sourceId: "fractionaljobs", gigs }], { db: temp.db(), now: T(day) });
  return read;
}

/** Stores `slugs` as described green gigs, seen open on day 1. */
function fjSeed(...slugs: string[]) {
  recordScan([{
    sourceId: "fractionaljobs",
    gigs: slugs.map((slug): Gig => ({ sourceId: "fractionaljobs", externalId: slug, title: `Role ${slug}`, company: "Example Co", url: `https://www.fractionaljobs.io/jobs/${slug}`, description: "Read earlier.", tier: "green" })),
  }], { db: temp.db(), now: T(1) });
}

const JOB = fjKey("job");

/** The job's own page says closed on day 2. */
async function closedByItsPage() {
  fjSeed("job", "other");
  pages.set("other", OPEN).set("job", CLOSED);
  await fjScan(["job", "other"], 2);
  expect(stored(JOB)).toMatchObject({ status: "archived", outcomeSource: "scan" });
}

describe("FractionalJobs: a gig its page said is closed", () => {
  it("stays closed in six more scans that list it without a reading of its page", async () => {
    await closedByItsPage();
    pages.delete("job");
    const seen: string[] = [];
    for (let day = 3; day <= 8; day++) {
      await fjScan(["job", "other"], day);
      seen.push(stored(JOB).status);
    }
    expect(seen).toEqual(Array(6).fill("archived"));
  });

  it("stays closed while its page still says so, and opens once the page shows it open", async () => {
    await closedByItsPage();
    for (let day = 3; day <= 5; day++) {
      expect(await fjScan(["job", "other"], day)).toContain("job");
      expect(stored(JOB).status).toBe("archived");
    }
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 6);
    expect(stored(JOB)).toMatchObject({ status: "new", outcomeSource: null, outcomeReason: null, outcomeNote: null, unavailableSince: null });
  });

  it("stays closed when it leaves the list and comes back without a reading", async () => {
    await closedByItsPage();
    pages.delete("job");
    await fjScan(["other"], 3);
    await fjScan(["job", "other"], 4);
    expect(stored(JOB).status).toBe("archived");
  });

  it("is said closed, not missing, when its page says so after it went missing", async () => {
    fjSeed("job", "other");
    pages.set("other", OPEN);
    await fjScan(["other"], 2);
    recordScan([{ sourceId: "fractionaljobs", isFullScan: false, gigs: [{ ...stored(JOB), closed: true }] }], { db: temp.db(), now: T(3) });
    await fjScan(["job", "other"], 4);
    expect(stored(JOB).status).toBe("archived");
  });

  it("reads closed gigs in turn, oldest reading first, within the page budget", async () => {
    const open = Array.from({ length: 20 }, (_, i) => `open-${i}`);
    const closed = Array.from({ length: 5 }, (_, i) => `closed-${i}`);
    fjSeed(...open, ...closed);
    for (const slug of open) pages.set(slug, OPEN);
    for (const slug of closed) pages.set(slug, CLOSED);
    await fjScan(closed, 2);
    expect(closed.map((slug) => stored(fjKey(slug)).status)).toEqual(Array(5).fill("archived"));

    // Pages that fail to load must not hold the turn either.
    pages.delete("closed-0");
    const turns: string[] = [];
    for (let day = 3; day <= 4; day++) {
      const pagesRead = await fjScan([...open, ...closed], day);
      expect(pagesRead).toHaveLength(15);
      const share = pagesRead.filter((slug) => slug.startsWith("closed-"));
      expect(share.length).toBeLessThanOrEqual(3);
      turns.push(...share);
    }
    expect(new Set(turns)).toEqual(new Set(closed));
  });
});

describe("FractionalJobs: a gig that was only missing, or closed before the kind was stored", () => {
  it("opens a missing gig when the list shows it again, with no page read", async () => {
    fjSeed("job", "other");
    pages.set("other", OPEN);
    await fjScan(["other"], 2);
    expect(stored(JOB)).toMatchObject({ status: "archived", outcomeReason: "expired_unapplied" });
    expect(await fjScan(["job", "other"], 3)).not.toContain("job");
    expect(stored(JOB)).toMatchObject({ status: "new", outcomeReason: null });
  });

  it("treats an older row, whose kind is not known, as said closed", async () => {
    fjSeed("job", "other");
    pages.set("other", OPEN);
    await fjScan(["other"], 2);
    sqlSet("UPDATE gigs SET closed_as = NULL WHERE key = ?", JOB);
    await fjScan(["job", "other"], 3);
    expect(stored(JOB).status).toBe("archived");
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 4);
    expect(stored(JOB).status).toBe("new");
  });
});

describe("FractionalJobs: a closed gig with an application", () => {
  const apply = () => recordApplication({ gigKey: JOB, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: T(1) }, { db: temp.db() });

  async function appliedThenClosed() {
    fjSeed("job", "other");
    apply();
    pages.set("other", OPEN).set("job", CLOSED);
    await fjScan(["job", "other"], 2);
    expect(stored(JOB)).toMatchObject({ status: "archived", outcomeSource: "scan", outcomeReason: "withdrawn" });
  }

  it("goes back to applied, never new, only once its page shows it open", async () => {
    await appliedThenClosed();
    pages.delete("job");
    await fjScan(["job", "other"], 3);
    expect(stored(JOB).status).toBe("archived");
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 4);
    expect(stored(JOB).status).toBe("applied");
  });

  it.each(["archived", "ignored"] as const)("keeps what a person then set to %s, with the note", async (status) => {
    await appliedThenClosed();
    setStatus(JOB, status, { db: temp.db(), note: "Not for me" });
    pages.set("job", OPEN);
    for (let day = 3; day <= 4; day++) await fjScan(["job", "other"], day);
    expect(stored(JOB)).toMatchObject({ status, outcomeNote: "Not for me", outcomeSource: "manual" });
  });

  it("keeps a person's archive without a note, also when the listing had only gone missing", async () => {
    fjSeed("job", "other");
    apply();
    pages.set("other", OPEN).set("job", OPEN);
    await fjScan(["other"], 2);
    expect(stored(JOB).outcomeReason).toBe("withdrawn");
    setStatus(JOB, "archived", { db: temp.db() });
    await fjScan(["job", "other"], 3);
    expect(stored(JOB).status).toBe("archived");
  });

  it("is refused by the submit check without a way to reopen it", async () => {
    const reason = () => evaluateSubmitFit(JOB, config, { db: temp.db(), route: "browser" }).refusals.find((r) => r.rule === "fresh")?.reason;
    await appliedThenClosed();
    expect(reason()).toContain("stored record is closed");
    expect(reason()).toContain("application is on record");
    expect(reason()).not.toContain("update_gig_status");
  });

  it("is refused with the way to reopen it when no application is on record", async () => {
    await closedByItsPage();
    const refusal = evaluateSubmitFit(JOB, config, { db: temp.db(), route: "browser" }).refusals.find((r) => r.rule === "fresh")?.reason;
    expect(refusal).toContain("stored record is closed");
    expect(refusal).toContain("update_gig_status status=new");
  });
});

describe("the queue row of a gig that opens again", () => {
  const rows = () => listApplyQueue({ gigKey: JOB }, { db: temp.db() });
  const active = () => rows().filter((row) => ["queued", "deferred", "running"].includes(row.state));
  const enqueue = (platform = "fractionaljobs") => enqueueApplication({ gigKey: JOB, platform, url: "https://example.test/job", role: "Role job" }, { db: temp.db(), now: T(1) });
  const prune = (day: number) => rescoreAndPruneApplyQueue(config, { db: temp.db(), now: T(day) });

  async function parkedWhileClosed(...platforms: string[]) {
    fjSeed("job", "other");
    for (const platform of platforms) enqueue(platform);
    pages.set("other", OPEN).set("job", CLOSED);
    await fjScan(["job", "other"], 2);
    prune(2);
    expect(rows().map((row) => row.state)).toEqual(platforms.map(() => "parked"));
  }

  it("is active again, once, and can be claimed", async () => {
    await parkedWhileClosed("fractionaljobs");
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 3);
    await fjScan(["job", "other"], 4);
    expect(enqueue().created).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(active()).toHaveLength(1);
    expect(claimNextApplyItem({ now: T(4) }, { db: temp.db() })?.gigKey).toBe(JOB);
  });

  it("stays parked while the gig is closed", async () => {
    await parkedWhileClosed("fractionaljobs");
    await fjScan(["job", "other"], 3);
    expect(active()).toHaveLength(0);
  });

  it("leaves one active row when the gig was queued on two platforms", async () => {
    await parkedWhileClosed("fractionaljobs", "greenhouse");
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 3);
    expect(rows()).toHaveLength(2);
    expect(active()).toHaveLength(1);
  });

  it("is active again when a person reopens the gig", async () => {
    await parkedWhileClosed("fractionaljobs");
    setStatus(JOB, "new", { db: temp.db() });
    expect(active()).toHaveLength(1);
  });

  it.each([
    ["skipped", "not a fit"],
    ["skipped", "evicted before apply: gig rate is out-of-band"],
    ["skipped", 'evicted before apply: gig status is "ignored"'],
    ["needs-human", "sign in first"],
  ])("does not touch a row parked as %s: %s", async (status, note) => {
    await parkedWhileClosed("fractionaljobs");
    sqlSet("UPDATE apply_queue SET last_status = ?, last_note = ? WHERE gig_key = ?", status, note, JOB);
    pages.set("job", OPEN);
    await fjScan(["job", "other"], 3);
    expect(stored(JOB).status).toBe("new");
    expect(active()).toHaveLength(0);
  });

  it("does not come back for a gig with an application, also when it is set to new by hand", async () => {
    await parkedWhileClosed("fractionaljobs");
    recordApplication({ gigKey: JOB, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: T(2) }, { db: temp.db() });
    sqlSet("UPDATE apply_queue SET state = 'parked', last_status = 'skipped', last_note = 'evicted before apply: gig status is \"archived\"' WHERE gig_key = ?", JOB);
    setStatus(JOB, "new", { db: temp.db() });
    expect(active()).toHaveLength(0);
  });
});

// --- LinkedIn -------------------------------------------------------------
const LI_CLOSED = fixture("linkedin-posting-ladders-closed.html");
const LI_OPEN = LI_CLOSED.replace(/<figure class="closed-job">.*<\/figure>/, "");
const liKey = (id: string) => `linkedin:${id}`;
const liCard = (id: string, company: string) => `<li><div class="base-search-card" data-entity-urn="urn:li:jobPosting:${id}">
  <a class="base-card__full-link" href="https://www.linkedin.com/jobs/view/role-${id}"></a><h3 class="base-search-card__title">Role ${id}</h3>
  <h4 class="base-search-card__subtitle"><a href="https://www.linkedin.com/company/example">${company}</a></h4></div></li>`;
/** An open posting with no off-site Apply URL, so gigs do not merge. */
const plain = (html: string) => html.replace(/<code id="applyUrl"[\s\S]*?<\/code>/, "");

async function liScan(ids: string[], day: number, company = "Ladders"): Promise<string[]> {
  read = [];
  vi.stubGlobal("fetch", async (url: string | URL) => {
    if (!String(url).includes("/jobPosting/")) return response(`<ul>${ids.map((id) => liCard(id, company)).join("")}</ul>`);
    const id = String(url).split("/jobPosting/")[1]!;
    read.push(id);
    const page = pages.get(id);
    return page === undefined ? response("", false) : response(page);
  });
  const gigs = await linkedinSource.fetch({ id: "linkedin", enabled: true }, profile);
  recordScan([{ sourceId: "linkedin", gigs }], { db: temp.db(), now: T(day) });
  return read;
}

describe("LinkedIn reposts", () => {
  /** Posting 900 is seen open on day 1 and its page says closed on day 2. */
  async function closedRepost() {
    pages.set("900", plain(LI_OPEN)).set("901", plain(LI_OPEN));
    await liScan(["900", "901"], 1);
    expect(stored(liKey("900")).status).toBe("new");
    pages.set("900", plain(LI_CLOSED));
    await liScan(["900", "901"], 2);
    expect(stored(liKey("900")).status).toBe("archived");
  }

  it("keep a closed posting closed in six scans whose page budget is used up, or whose page is not the posting", async () => {
    await closedRepost();
    const many = Array.from({ length: 20 }, (_, i) => String(100 + i));
    for (const id of many) pages.set(id, plain(LI_OPEN));
    const seen: string[] = [];
    for (let day = 3; day <= 8; day++) {
      if (day === 6) pages.set("900", "<html><body>Sign in to continue</body></html>");
      const pagesRead = await liScan([...many, "900"], day);
      expect(pagesRead).toHaveLength(MAX_REPOST_DETAILS);
      seen.push(stored(liKey("900")).status);
    }
    expect(seen).toEqual(Array(6).fill("archived"));
  });

  it("open a closed posting once its page shows it open, though the budget is used up by others", async () => {
    await closedRepost();
    const many = Array.from({ length: 20 }, (_, i) => String(100 + i));
    for (const id of [...many, "900"]) pages.set(id, plain(LI_OPEN));
    expect(await liScan([...many, "900"], 3)).toContain("900");
    expect(stored(liKey("900")).status).toBe("new");
  });

  it("read the page of an older closed gig that is not a repost, and open it", async () => {
    await liScan(["700", "701"], 1, "Example Co");
    await liScan(["701"], 2, "Example Co");
    sqlSet("UPDATE gigs SET closed_as = NULL WHERE key = ?", liKey("700"));
    expect(await liScan(["700", "701"], 3, "Example Co")).toEqual(["700"]);
    expect(stored(liKey("700")).status).toBe("archived");
    pages.set("700", plain(LI_OPEN));
    await liScan(["700", "701"], 4, "Example Co");
    expect(stored(liKey("700"))).toMatchObject({ status: "new", company: "Example Co" });
  });

  it("open the listing a repost merged into only when it was the repost that said closed", async () => {
    const own = "ladders:5550003";
    const direct: Gig = { sourceId: "ladders", externalId: "5550003", title: "Head of Data", url: "https://www.theladders.com/job/head-of-data-globex-chicago-il_5550003" };
    const ladders = (day: number, over: Partial<Gig> = {}) => recordScan([{ sourceId: "ladders", isFullScan: false, gigs: [{ ...direct, ...over }] }], { db: temp.db(), now: T(day) });
    ladders(1);
    pages.set("900", LI_OPEN);
    await liScan(["900"], 1);
    pages.set("900", LI_CLOSED);
    await liScan(["900"], 2);
    expect(stored(own).status).toBe("archived");
    ladders(3);
    expect(stored(own).status).toBe("archived");
    pages.set("900", LI_OPEN);
    await liScan(["900"], 4);
    expect(stored(own)).toMatchObject({ status: "new", unavailableSince: null });

    pages.set("900", LI_CLOSED);
    await liScan(["900"], 5);
    ladders(5, { closed: true });
    pages.set("900", LI_OPEN);
    await liScan(["900"], 6);
    expect(stored(own).status).toBe("archived");
  });
});
