import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/index.js";
import { listIssues, raiseIssue } from "../../notify/issues.js";
import { reportBrowserApply } from "../browser-report.js";
import { changeWork, currentIssues, listStuckApplications, sweepStuck } from "../stuck.js";

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn() }));
const start = "2026-01-01T00:00:00.000Z";
const now = "2026-01-01T00:20:00.000Z";
const later = "2026-01-01T00:21:00.000Z";
beforeEach(() => {
  vi.stubEnv("GIGRADAR_DB_PATH", ":memory:");
  const db = getDb();
  db.prepare(`INSERT INTO gigs(key,source_id,external_id,title,url,first_seen,last_seen)
    VALUES ('a','board','1','Private','url',?,?)`).run(start, start);
});
afterEach(() => { closeDb(); vi.unstubAllEnvs(); });

function report(status: string, at = start, gig = "a") {
  getDb().prepare(`INSERT INTO apply_browser_reports(report_id,platform,gig_key,observed_at,status,reason)
    VALUES (?, 'p', ?, ?, ?, 'captcha')`).run(gig + status + at, gig, at, status);
}
function attempt(gig: string, status: string, reasons = "[]") {
  getDb().prepare(`INSERT INTO apply_attempts(gig_key,platform,status,started_at,finished_at,reasons)
    VALUES (?, 'p', ?, ?, ?, ?)`).run(gig, status, start, status === "running" ? null : now, reasons);
}

it("unions four sources and excludes headless failures and terminal attempts", () => {
  report("started");
  report("blocked", start, "b");
  report("needs-answer", start, "c");
  attempt("d", "running");
  attempt("e", "needs-human");
  attempt("f", "failed", '["error: the agent stopped relaying preview calls"]');
  attempt("g", "interrupted", '["relay-stopped"]');
  attempt("h", "failed", '["headless browser error"]');
  getDb().prepare(`INSERT INTO apply_queue(gig_key,platform,url,role,state,last_status,created_at,updated_at)
    VALUES ('i','p','url','role','parked','needs-answer',?,?)`).run(start, start);
  const keys = () => listStuckApplications(now).map(i => i.gigKey).sort();
  expect(keys()).toEqual(["a","b","c","d","e","f","g","i"]);
  for (const key of keys()) attempt(key, "submitted");
  expect(keys()).toEqual([]);
});

it("pauses only timeout evidence while owner work is open and respects config", () => {
  report("started");
  attempt("d", "running");
  expect(listStuckApplications(now, { apply: { stuckAfterMinutes: 21 } })).toEqual([]);
  expect(sweepStuck(now).raised).toBe(2);
  for (const key of ["a", "d"]) changeWork(key, start, { via: "resume", state: "reopened", holder: "lane" }, {}, now);
  expect(sweepStuck(now).raised).toBe(0);
  report("blocked", now);
  expect(sweepStuck(now).raised).toBe(0);
  expect(listStuckApplications(now).find(item => item.gigKey === "a")?.reason).toBe("captcha");
});

it("raises inside reporting, ranks first, dedupes and starts a fresh episode after submission", async () => {
  const blocked = (at: string) => reportBrowserApply({
    reportId: at, gigKey: "a", platform: "p", observedAt: at, status: "blocked", reason: "captcha", detail: "Private",
  }, { now: at });
  blocked(start);
  expect(listIssues()).toHaveLength(1);
  blocked(now);
  const ordinary = { severity: "error", source: "other", title: "Other", message: "Other" } as const;
  expect(await raiseIssue(ordinary)).toBe(await raiseIssue(ordinary));
  expect(listIssues()[0]).toMatchObject({ dedupeKey: "stuck:a:" + start, severity: "error", context: { discoveryBoard: "board" } });
  expect(JSON.stringify(listIssues())).not.toContain("Private");
  expect(currentIssues(now, {})).toHaveLength(2);
  expect(sweepStuck(now)).toEqual({ raised: 0, resolved: 0 });
  getDb().prepare("INSERT INTO applications(gig_key,channel,submitted_at) VALUES ('a','manual',?)").run(now);
  expect(currentIssues(now, {})).toHaveLength(1);
  expect(sweepStuck(now).resolved).toBe(1);
  blocked(later);
  expect(listIssues()[0]?.dedupeKey).toBe("stuck:a:" + later);
  expect(listIssues()).toHaveLength(3);
});

it.each(["filled", "ignored", "abandoned"])("resolves on %s", end => {
  report("blocked");
  expect(sweepStuck(start).raised).toBe(1);
  if (end === "filled") report("filled", now);
  if (end === "ignored") {
    getDb().exec("UPDATE gigs SET status='ignored'");
    expect(sweepStuck(now).resolved).toBe(0);
    getDb().exec("UPDATE gigs SET outcome_note='Wrong role'");
  }
  if (end === "abandoned") changeWork("a", start, { via: "set", state: "abandoned", reason: "Not a fit" }, {}, now);
  expect(sweepStuck(now).resolved).toBe(end === "abandoned" ? 0 : 1);
  expect(listIssues({ open: true })).toEqual([]);
});

it("skips malformed records with one warning and sweeps idempotently", () => {
  report("blocked");
  report("started", "broken", "b");
  attempt("c", "failed", "{");
  expect(sweepStuck(now)).toEqual({ raised: 1, resolved: 0 });
  expect(sweepStuck(now)).toEqual({ raised: 0, resolved: 0 });
  expect(listIssues().map(i => i.severity)).toEqual(["error", "warning"]);
});
