import { beforeEach, describe, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ mailbox: { outcome: "ok" } as { outcome: string; error?: string }, tracker: "synced", retry: { ok: true } as { ok: boolean; error?: string }, worked: [] as string[] }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/config/load", () => ({ loadConfig: () => ({ sources: [{ id: "mail", enabled: true, options: {} }] }) }));
vi.mock("@/lib/inbox/mailboxes", () => ({ isMailboxSource: (s: { id: string }) => s.id === "mail", sweepMailbox: async () => world.mailbox }));
vi.mock("@/lib/trackers/register-all", () => ({ registerAllTrackers: () => {} }));
vi.mock("@/lib/trackers/tracker", () => ({
  getTracker: (id: string) => id === "board-tracker" ? { id, sourceId: "board" } : undefined, trackerSourceId: (t: { sourceId: string }) => t.sourceId,
}));
vi.mock("@/lib/trackers/reconcile", () => ({ syncTracker: async () => ({ outcome: world.tracker }) }));
vi.mock("@/lib/notify/outages", () => ({
  recordSourceSuccess: (id: string, channel: string) => { world.worked.push(`${id}/${channel}`); }, sourceDisplayName: (id: string) => `Name of ${id}`,
}));
vi.mock("../actions", () => ({ retrySourceAction: async () => world.retry }));
vi.mock("../capture-eligible", () => ({ captureEligibleSourceIds: () => ["board"] }));

import type { StoredIssue } from "@/lib/notify/issues";
import { checkAgainAction } from "../outage-actions";
import { outageFixes } from "../outage-fixes";

beforeEach(() => Object.assign(world, { mailbox: { outcome: "ok" }, tracker: "synced", retry: { ok: true }, worked: [] }));

describe("Check again (PANT-4782)", () => {
  it("tries the part that failed, and reports a second failure", async () => {
    for (const [id, channel] of [["board", "scan"], ["mail", "mailbox"], ["board-tracker", "tracker"]] as const) {
      expect(await checkAgainAction(id, channel), channel).toMatchObject({ ok: true });
    }
    expect(world.worked).toEqual(["board-tracker/tracker"]);
    Object.assign(world, { mailbox: { outcome: "failed", error: "no answer" }, tracker: "partial", retry: { ok: false, error: "still down" }, worked: [] });
    for (const [id, channel, error] of [["board", "scan", "still down"], ["mail", "mailbox", "no answer"], ["board-tracker", "tracker", "not all"], ["gone", "mailbox", "no longer connected"]] as const) {
      expect(await checkAgainAction(id, channel)).toMatchObject({ ok: false, error: expect.stringContaining(error) });
    }
    expect(world.worked).toEqual([]);
  });
});

describe("the one button", () => {
  const issue = (id: string, context: Record<string, unknown> | null) => ({ id, context }) as unknown as StoredIssue;
  it("signs in when that is the fix, reconnects a mailbox on its page, and otherwise checks again", () => {
    const fixes = outageFixes([
      issue("1", { sourceId: "board", channel: "scan", kind: "signed-out" }), issue("2", { sourceId: "board-tracker", channel: "tracker", kind: "signed-out" }),
      issue("3", { sourceId: "mail", channel: "mailbox", kind: "signed-out" }), issue("4", { sourceId: "board", channel: "scan", kind: "source-down" }),
      issue("5", { sourceId: "board" }), issue("6", null),
    ]);
    expect(Object.fromEntries(Object.entries(fixes).map(([id, f]) => [id, [f.signInSourceId, f.connectPage]]))).toEqual({
      1: ["board", null], 2: ["board", null], 3: [null, "/settings#mail"], 4: [null, null],
    });
  });
});
