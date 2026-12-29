// When t3_apply_* shows the tab to the user (PANT-2014): for a handoff
// (CAPTCHA, sign-in, code) and for the final review of a form the submit
// policy held back, never otherwise. The engine run is stubbed here, so
// each test picks the run's end; the relay, tools and actuator are real.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplyLoopOptions, ApplyLoopStep } from "../../lib/apply/apply-loop.js";
import { getDb } from "../../lib/store/index.js";
import { saveConfig } from "../../lib/config/save.js";
import { connectedClient, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

const run = vi.hoisted(() => ({ status: "filled", humanVerification: undefined as unknown }));

vi.mock("../../lib/apply/apply-loop.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  async runNextApplication(opts: ApplyLoopOptions): Promise<ApplyLoopStep> {
    const item = { gigKey: "example-board:1", platform: opts.platform, state: "done" } as never;
    const actuator = await opts.openActuator(item);
    await actuator.open("https://job-boards.greenhouse.io/example/jobs/1");
    if (run.status === "needs-human") await opts.handOff?.(item, run.humanVerification as never, actuator);
    return {
      ran: true, item, attemptId: 1, ignored: false, deferredUntil: null, resumeTailoring: { requested: false, tailoredResumeId: null, reason: null },
      result: { status: run.status, reasons: [], unanswered: [], submitAttempted: false, humanVerification: run.humanVerification } as never,
    };
  },
}));

useIsolatedGigradarHome();

type Step = { sessionId: string; done: boolean; call?: { callId: number; tool: string; args: Record<string, unknown> }; outcome?: Record<string, unknown>; instructions: string };

/** Plays the agent: answers every preview call like T3 would, and returns the calls and the end. */
async function drive(): Promise<{ calls: Step["call"][]; end: Step }> {
  saveConfig(validConfigDoc() as never);
  const { client, close } = await connectedClient();
  try {
    const calls: Step["call"][] = [];
    let last = parseJsonResult(await client.callTool({ name: "t3_apply_start", arguments: { platform: "greenhouse" } })) as Step;
    for (let i = 0; !last.done && i < 10; i += 1) {
      calls.push(last.call);
      const result = last.call!.tool === "preview_open" ? { tabId: "tab-7" } : {};
      last = parseJsonResult(await client.callTool({ name: "t3_apply_step", arguments: { sessionId: last.sessionId, callId: last.call!.callId, result } })) as Step;
    }
    return { calls, end: last };
  } finally {
    await close();
  }
}

const reveals = (calls: Step["call"][]) => calls.filter((c) => c?.tool === "preview_open" && c.args.open === true);

describe("t3 apply: when the tab is shown", () => {
  beforeEach(() => {
    run.humanVerification = undefined;
  });

  it("reveals a form the submit policy held back, for the owner's review", async () => {
    run.status = "filled";
    const { calls, end } = await drive();
    expect(calls[0]).toMatchObject({ tool: "preview_open", args: { open: false } });
    expect(reveals(calls)).toEqual([{ callId: 3, tool: "preview_open", args: { tabId: "tab-7", open: true } }]);
    expect(end.outcome).toMatchObject({ status: "filled", tabId: "tab-7", tabRevealed: true });
    expect(end.instructions).toMatch(/revealed for the user's review/);
  });

  it("reveals the tab once on a handoff", async () => {
    const now = new Date().toISOString();
    getDb().prepare(`INSERT INTO apply_attempts(gig_key,platform,status,started_at,finished_at)
      VALUES ('example-board:1','greenhouse','needs-human',?,?)`).run(now, now);
    run.status = "needs-human";
    run.humanVerification = { kind: "recaptcha" };
    const { calls, end } = await drive();
    expect(getDb().prepare("SELECT dedupe_key FROM issues").get()?.dedupe_key).toBe("stuck:example-board:1:" + now);
    expect(reveals(calls)).toHaveLength(1);
    expect(end.outcome).toMatchObject({ status: "needs-human", tabRevealed: true });
    expect(end.instructions).toMatch(/revealed to the user/);
  });

  it("keeps a failed run's tab in the background and offers it to the next run", async () => {
    run.status = "failed";
    const { calls, end } = await drive();
    expect(reveals(calls)).toEqual([]);
    expect(end.outcome).toMatchObject({ status: "failed", tabId: "tab-7", tabRevealed: false });
    expect(end.instructions).toContain('tabId "tab-7"');
  });
});
