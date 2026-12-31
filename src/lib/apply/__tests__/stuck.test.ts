import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb, getDb } from "../../store/index.js";
import { listIssues, raiseIssue } from "../../notify/issues.js";
import { reportBrowserApply } from "../browser-report.js";
import { deliverNotifications } from "../../notify/deliver.js";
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

describe("each new stop is told once (PANT-4782)", () => {
  const at = (clock: string) => `2026-01-01T${clock}:00.000Z`;
  const say = (clock: string, status: "blocked" | "filled") => reportBrowserApply({
    reportId: clock, gigKey: "a", platform: "p", observedAt: at(clock), status, ...(status === "blocked" ? { reason: "captcha" } : {}),
  } as Parameters<typeof reportBrowserApply>[0], { now: at(clock) });
  const popups = async (clock: string) => {
    let sent = 0;
    sweepStuck(at(clock));
    await deliverNotifications({}, { db: getDb(), now: new Date(at(clock)), timeZone: "UTC", send: async () => { sent++; } });
    return sent;
  };

  it("the same check again, after the form had been filled", async () => {
    say("10:00", "blocked");
    expect(await popups("10:00")).toBe(1);
    say("10:30", "filled");
    expect(await popups("10:31")).toBe(0);
    say("14:00", "blocked");
    expect(await popups("14:00")).toBe(1);
    expect(await popups("14:05")).toBe(0);
  });

  it.each(["10:20", "10:50"])("the same check again at %s, after the person cleared the first; the agent's lease may have lapsed", async (again) => {
    say("10:00", "blocked");
    expect(await popups("10:00")).toBe(1);
    changeWork("a", at("10:00"), { via: "resume", state: "reopened", holder: "lane" }, {}, at("10:05"));
    expect(await popups("10:06")).toBe(0);
    changeWork("a", at("10:00"), { via: "set", state: "owner-cleared" }, {}, at("10:10"));
    for (const clock of ["10:11", "10:19"]) expect(await popups(clock)).toBe(0);
    if (again > "10:40") expect(await popups("10:45")).toBe(0);
    say(again, "blocked");
    expect(await popups(again)).toBe(1);
    expect(await popups("10:55")).toBe(0);
  });

  it("not when the agent only repeats itself, nor when a later run was refused before it began", async () => {
    say("10:00", "blocked");
    expect(await popups("10:00")).toBe(1);
    say("10:30", "blocked");
    expect(await popups("10:30")).toBe(0);
    getDb().prepare(`INSERT INTO apply_attempts(gig_key,platform,lane,status,started_at,finished_at,reasons)
      VALUES ('a','p','loop','blocked',?,?,'["no draft exists for this gig"]')`).run(at("11:00"), at("11:00"));
    expect(await popups("11:05")).toBe(0);
  });
});
