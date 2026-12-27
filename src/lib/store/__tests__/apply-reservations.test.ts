// reserveApplySlots(): a closed gig cannot be reserved by key.
import { describe, expect, it } from "vitest";
import type { Config } from "../../types.js";
import { enqueueApplication, peekOrderedApplyItems } from "../apply-queue.js";
import { reservationPlan, reserveApplySlots } from "../apply-reservations.js";
import { listHoldEvents } from "../apply-hold-events.js";
import { recordScan, setStatus } from "../gigs.js";
import type { GigStatus } from "../types.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const t = useTempDb("apply-reservations");
const platform = "greenhouse";
const config: Pick<Config, "apply"> = { apply: { pacing: { dailyTarget: 1 } } };

function seed(...ids: string[]) {
  const gigs = ids.map((id) => ({
    sourceId: "src", externalId: id, title: `Staff Engineer ${id}`, company: `Example ${id}`,
    url: `https://boards.greenhouse.io/example/jobs/${id}`,
  }));
  recordScan([{ sourceId: "src", gigs }], { db: t.db(), now: at(0) });
  for (const id of ids) enqueue(id);
}
function enqueue(id: string, on = platform) {
  return enqueueApplication(
    { gigKey: `src:${id}`, platform: on, url: `https://boards.greenhouse.io/example/jobs/${id}`, company: `Example ${id}`, role: `Staff Engineer ${id}` },
    { db: t.db(), now: at(0) },
  ).item;
}
const markUnavailable = (id: string) =>
  t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = ?").run(at(1), `src:${id}`);
const needsCheck = (queueId: number) => t.db().prepare("UPDATE apply_queue SET needs_check = 1 WHERE id = ?").run(queueId);
const reserve = (...ids: string[]) =>
  reserveApplySlots({ platform, lane: "browser", gigKeys: ids.map((id) => `src:${id}`) }, { db: t.db(), config, now: at(10) });
const batchReasons = () => peekOrderedApplyItems({ platform, now: at(10) }, { db: t.db() }).skipped;

describe("reserving a closed gig by key", () => {
  it.each<GigStatus>(["applied", "interview", "archived", "ignored"])("refuses a gig that is %s and uses no place", (status) => {
    seed("closed", "open");
    setStatus("src:closed", status, { db: t.db() });

    const { reserved, refused } = reserve("closed", "open");
    // The only place of the day still goes to the open gig.
    expect(reserved.map((r) => r.gigKey)).toEqual(["src:open"]);
    expect(refused).toEqual([{ gigKey: "src:closed", limitType: "gig-closed", reason: `gig is ${status}` }]);
    expect(refused.map(({ gigKey, reason }) => ({ gigKey, reason }))).toEqual(batchReasons());
    expect(reservationPlan(config, t.db(), at(10)).summary).toMatchObject({ used: 1, reserved: 1, remaining: 0 });
    // A closed gig is not a limit that stopped the day.
    expect(listHoldEvents({}, { db: t.db() })).toEqual([]);
  });

  it("refuses a gig whose listing is unavailable, with the batch's reason", () => {
    seed("gone");
    markUnavailable("gone");
    const { reserved, refused } = reserve("gone");
    expect(reserved).toEqual([]);
    expect(refused).toMatchObject([{ gigKey: "src:gone", reason: "listing unavailable" }]);
    expect(batchReasons()).toEqual([{ gigKey: "src:gone", reason: "listing unavailable" }]);
  });

  it.each(["archived", "unavailable"])("still reserves an %s gig whose row needs a check", (how) => {
    seed("check");
    needsCheck(1);
    if (how === "archived") setStatus("src:check", "archived", { db: t.db() });
    else markUnavailable("check");
    expect(reserve("check")).toMatchObject({ reserved: [{ gigKey: "src:check" }], refused: [] });
  });

  it("does not let a check on another platform open this one", () => {
    seed("closed");
    needsCheck(enqueue("closed", "lever").id);
    setStatus("src:closed", "archived", { db: t.db() });
    expect(reserve("closed")).toMatchObject({ reserved: [], refused: [{ reason: "gig is archived" }] });
  });
});
