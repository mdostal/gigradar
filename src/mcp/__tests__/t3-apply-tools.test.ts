// t3_apply_start / t3_apply_step (PANT-2014): the apply engine filling a
// form in T3's preview browser, with this test playing the agent that makes
// each preview_* call. Real server over InMemoryTransport, real temp store,
// invented data, no browser.
import { describe, expect, it } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { listApplyAttempts, recordScan } from "../../lib/store/index.js";
import { connectedClient, expectToolError, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

type Step = { sessionId: string; done: boolean; call?: { callId: number; tool: string; args: Record<string, unknown> }; outcome?: Record<string, unknown> };

function seed(externalId = "4000001", company = "Example Robotics"): string {
  recordScan([{ sourceId: "example-board", isFullScan: false, gigs: [
    makeGig({ sourceId: "example-board", externalId, title: "Staff Platform Engineer", company, url: `https://job-boards.greenhouse.io/${company.toLowerCase().replace(/ /g, "")}/jobs/${externalId}` }),
  ] }]);
  return `example-board:${externalId}`;
}

describe("t3 apply tools", () => {
  it("says why nothing ran when the queue is empty, or the kill switch is on", async () => {
    saveConfig(validConfigDoc() as never);
    const { client, close } = await connectedClient();
    try {
      const empty = parseJsonResult(await client.callTool({ name: "t3_apply_start", arguments: { platform: "greenhouse" } })) as Step;
      expect(empty).toMatchObject({ done: true, outcome: { ran: false, reason: "empty" } });

      saveConfig(validConfigDoc({ autoFire: { killSwitch: true, rules: [] } }) as never);
      const stopped = parseJsonResult(await client.callTool({ name: "t3_apply_start", arguments: { platform: "greenhouse" } })) as Step;
      expect(stopped).toMatchObject({ done: true, outcome: { ran: false, reason: "kill-switch" } });
    } finally {
      await close();
    }
  });

  it("reports per-application resume tailoring from the config, or as this run asked (#463)", async () => {
    const onApproval = { submitPolicy: { default: "on-approval" } };
    const { client, close } = await connectedClient();
    const outcomeOf = async (args: Record<string, unknown>) => {
      let step = parseJsonResult(await client.callTool({ name: "t3_apply_start", arguments: { platform: "greenhouse", ...args } })) as Step;
      for (let i = 0; !step.done && i < 10; i += 1) {
        step = parseJsonResult(await client.callTool({ name: "t3_apply_step", arguments: { sessionId: step.sessionId, callId: step.call!.callId, error: "net::ERR_FAILED" } })) as Step;
      }
      return step.outcome;
    };
    try {
      saveConfig(validConfigDoc({ ...onApproval, apply: { tailorResumePerApplication: true } }) as never);
      const gigKey = seed();
      expect(parseJsonResult(await client.callTool({ name: "get_apply_overview", arguments: {} }))).toMatchObject({ tailorResumePerApplication: true });
      await client.callTool({ name: "enqueue_application", arguments: { gigKey } });
      // The listing here has no description, so the stored resume is kept and the reason given.
      expect(await outcomeOf({})).toMatchObject({ ran: true, resumeTailoring: { requested: true, tailoredResumeId: null, reason: expect.stringMatching(/too short/) } });
      await client.callTool({ name: "enqueue_application", arguments: { gigKey: seed("4000002", "Example Optics") } });
      expect(await outcomeOf({ tailorResumePerApplication: false })).toMatchObject({ ran: true, resumeTailoring: { requested: false } });
    } finally {
      await close();
    }
  });

  it("opens a background tab through the agent, and records the attempt when the page fails to load", async () => {
    saveConfig(validConfigDoc({ submitPolicy: { default: "on-approval" } }) as never);
    const gigKey = seed();
    const { client, close } = await connectedClient();
    try {
      await client.callTool({ name: "enqueue_application", arguments: { gigKey } });

      const first = parseJsonResult(await client.callTool({ name: "t3_apply_start", arguments: { platform: "greenhouse", profileId: "work" } })) as Step;
      expect(first).toMatchObject({ done: false, call: { callId: 1, tool: "preview_open", args: { open: false, reuseExistingTab: false, profileId: "work" } } });

      const step = (args: Record<string, unknown>) => client.callTool({ name: "t3_apply_step", arguments: { sessionId: first.sessionId, ...args } });
      // The agent hands back T3's JSON text: read as the object.
      const second = parseJsonResult(await step({ callId: 1, result: '{"tabId":"tab-3"}' })) as Step;
      expect(second.call).toEqual({ callId: 2, tool: "preview_navigate", args: { tabId: "tab-3", url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001", readiness: "load" } });

      expectToolError(await step({ callId: 1, result: {} }));

      let last = parseJsonResult(await step({ callId: 2, error: "net::ERR_NAME_NOT_RESOLVED" })) as Step;
      // The engine may close or reveal the tab first; answer whatever else it asks until the run ends.
      for (let i = 0; !last.done && i < 10; i += 1) last = parseJsonResult(await step({ callId: last.call!.callId, result: {} })) as Step;
      expect(last).toMatchObject({ done: true, outcome: { ran: true, gigKey, submitAttempted: false, resumeUsed: null, resumeTailoring: { requested: false } } });
      expect(String((last.outcome as { reasons: string[] }).reasons.join(" "))).toMatch(/ERR_NAME_NOT_RESOLVED/);
      expect(listApplyAttempts({ gigKey })).toHaveLength(1);

      expectToolError(await step({ callId: 3, result: {} }));
    } finally {
      await close();
    }
  });
});
