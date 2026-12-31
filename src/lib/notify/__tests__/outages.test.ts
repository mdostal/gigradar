import { describe, expect, it } from "vitest";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { listNotificationEvents } from "../events.js";
import { listIssues } from "../issues.js";
import { recordSessionWorking, recordSourceFailure, recordSourceSuccess, reportLastingOutages, type OutageChannel } from "../outages.js";

const temp = useTempDb("outages");
const at = (hours: number) => new Date(Date.UTC(2026, 11, 1, 10) + hours * 3_600_000).toISOString();
const fail = (hours: number, needsSignIn = false, channel: OutageChannel = "scan", sourceId = "gofractional") =>
  recordSourceFailure({ sourceId, channel, needsSignIn }, { db: temp.db(), now: at(hours) });
const report = (hours: number, active = true, sourceDownAfterHours = 24) =>
  reportLastingOutages({ sourceDownAfterHours }, () => active, { db: temp.db(), now: at(hours) });
const told = () => listNotificationEvents({ db: temp.db() }).map((e) => e.title).reverse();

describe("outages (PANT-4782)", () => {
  it("is told once after the set time, and again only after it has worked in between", () => {
    fail(0); fail(12); report(23);
    expect(told()).toEqual([]);
    fail(24); report(24); report(25); fail(48); report(48); report(72);
    expect(told()).toEqual(["GoFractional has not worked for 24 hours"]);
    expect(listIssues({ open: true }, { db: temp.db() })).toMatchObject([{ severity: "error", context: { sourceId: "gofractional", channel: "scan", kind: "source-down" } }]);
    recordSourceSuccess("gofractional", "scan", { db: temp.db(), now: at(73) });
    expect(listIssues({ open: true }, { db: temp.db() })).toEqual([]);
    fail(80); fail(104); report(104);
    expect(told()).toHaveLength(2);
  });

  it("honours a different set time", () => {
    fail(0); fail(3); report(3, true, 4);
    expect(told()).toEqual([]);
    fail(4); report(4, true, 4);
    expect(told()).toEqual(["GoFractional has not worked for 4 hours"]);
  });

  it("one sign-in page is not a sign-out; a second, later one is", () => {
    fail(0, true); report(1);
    fail(0.1, true); report(1);
    expect(told()).toEqual([]);
    fail(1, true); report(1);
    expect(told()).toEqual(["GoFractional signed you out"]);
    expect(listNotificationEvents({ db: temp.db() })[0]).toMatchObject({ kind: "signed-out", action: "Sign in", page: "/issues?source=gofractional&channel=scan" });
  });

  it("a session seen working between two sign-in pages means it was never signed out", () => {
    fail(0, true);
    recordSessionWorking("gofractional", { db: temp.db(), now: at(0.5) });
    fail(4, true); report(4);
    expect(told()).toEqual([]);
  });

  it("a board failing in its scan and in its status sync is one message", () => {
    fail(0); fail(0, false, "tracker"); fail(24); fail(24, false, "tracker"); report(24); report(25);
    expect(told()).toHaveLength(1);
  });

  it("says nothing about a source that was turned off, or an old failure after a week asleep", () => {
    fail(0); fail(24); report(24, false);
    expect(told()).toEqual([]);
    report(24 * 7);
    expect(told()).toEqual([]);
  });
});
