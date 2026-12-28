import { expect, it } from "vitest";
import { listDailyActions } from "../../lib/daily/actions.js";
import { importAvenues, listAvenues, saveAvenue } from "../../lib/store/avenues.js";
import { callTool, expectToolError, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

it("keeps monthly local dates anchored and RSVPs per occurrence", async () => {
  const workshop = {
    kind: "workshop",
    title: "Workflow demos",
    date: "2028-01-31",
    time: "18:30",
    months: 3,
  };
  parseJsonResult(await callTool("save_avenue", workshop));
  const events = listAvenues();
  expect(events.map((e) => e.date)).toEqual(["2028-01-31", "2028-02-29", "2028-03-31"]);
  const eventId = events[1]!.id;
  const attendee = { kind: "attendee", title: "Guest", stage: "confirmed", eventId };
  parseJsonResult(await callTool("save_avenue", attendee));
  expect(parseJsonResult(await callTool("list_avenues", { eventId }))).toMatchObject({ items: [attendee] });
  expectToolError(await callTool("save_avenue", { ...attendee, eventId: listAvenues()[3]!.id }));
  expectToolError(await callTool("save_avenue", { ...workshop, date: "2027-02-29" }));
});

it("shares updates with the dashboard and rejects stale edits", async () => {
  const lead = saveAvenue({ kind: "corporate training", title: "Inquiry", followUp: "2027-01-05" })[0]!;
  const due = () => callTool("list_avenues", { followUpBy: lead.followUp }).then(parseJsonResult);
  expect(await due()).toEqual({ items: [lead] });
  parseJsonResult(await callTool("save_avenue", { ...lead, stage: "done" }));
  expect(await due()).toEqual({ items: [] });
  expect(() => saveAvenue(lead)).toThrow(/Stale/);
  expect(listAvenues()[0]!.stage).toBe("done");
});

it("validates the whole starter and preserves local changes on reimport", () => {
  const lead = { kind: "grant", title: "Training fund", date: "2028-02-01" };
  expect(() => importAvenues([lead, { kind: "attendee" }])).toThrow();
  expect(listAvenues()).toEqual([]);
  importAvenues([lead]);
  saveAvenue({ ...listAvenues()[0]!, stage: "applied" });
  importAvenues([lead]);
  expect(listAvenues()).toMatchObject([{ ...lead, stage: "applied" }]);
});

it("puts a creator deal in the daily brief when its follow-up is due", async () => {
  const deal = {
    kind: "creator deal",
    title: "Example Denim reel",
    stage: "applied",
    followUp: "2028-03-02",
    notes: "Film a squat test\nhttps://example.com/draft",
  };
  const { items } = parseJsonResult(await callTool("save_avenue", deal)) as { items: ReturnType<typeof listAvenues> };
  const lines = [{ id: "main" }, { id: "other" }] as Parameters<typeof listDailyActions>[0]["lines"];
  const due = (now: string, groupId = "main") =>
    listDailyActions({ groupId, lines, now: new Date(now), timezone: "America/Chicago" });

  // 03:00 UTC on the 2nd is still the 1st in Chicago.
  expect(due("2028-03-02T03:00:00Z")).toEqual([]);
  expect(due("2028-03-02T15:00:00Z")).toMatchObject([
    { kind: "follow-up", title: "Creator deal: Example Denim reel", detail: "Film a squat test", overdue: false },
  ]);
  expect(due("2028-03-03T15:00:00Z")).toMatchObject([{ overdue: true }]);
  expect(due("2028-03-03T15:00:00Z", "other")).toEqual([]);
  saveAvenue({ ...items[0]!, stage: "done" });
  expect(due("2028-03-03T15:00:00Z")).toEqual([]);
});
