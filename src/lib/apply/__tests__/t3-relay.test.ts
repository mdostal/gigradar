import { describe, expect, it } from "vitest";
import { createPreviewRelay } from "../t3-relay.js";

describe("createPreviewRelay", () => {
  it("parks each preview call until the agent answers it, then returns the run's outcome", async () => {
    const relay = createPreviewRelay(async (tools) => {
      const opened = (await tools.call("preview_open", { open: false })) as { tabId: string };
      const status = (await tools.call("preview_status", { tabId: opened.tabId })) as { url: string };
      return `done at ${status.url}`;
    });

    expect(await relay.next()).toEqual({ kind: "call", call: { callId: 1, tool: "preview_open", args: { open: false } } });
    // Asking again before answering gives the same call: nothing is lost on a retry.
    expect(await relay.next()).toMatchObject({ kind: "call", call: { callId: 1 } });
    relay.resolve(1, { tabId: "tab-7" });
    expect(await relay.next()).toEqual({ kind: "call", call: { callId: 2, tool: "preview_status", args: { tabId: "tab-7" } } });
    relay.resolve(2, { url: "https://a.example.com/x" });
    expect(await relay.next()).toEqual({ kind: "done", value: "done at https://a.example.com/x" });
    expect(relay.finished).toBe(true);
  });

  it("hands a failed call to the run as a throw, and reports a run that throws", async () => {
    const relay = createPreviewRelay(async (tools) => {
      try {
        await tools.call("preview_navigate", { tabId: "t", url: "https://a.example.com" });
      } catch (e) {
        throw new Error(`run saw: ${(e as Error).message}`);
      }
    });
    await relay.next();
    relay.reject(1, "net::ERR_NAME_NOT_RESOLVED");
    expect(await relay.next()).toEqual({ kind: "error", message: "run saw: net::ERR_NAME_NOT_RESOLVED" });
  });

  it("refuses an answer to a call that is not the pending one", async () => {
    const relay = createPreviewRelay(async (tools) => tools.call("preview_status", { tabId: "t" }));
    await relay.next();
    expect(() => relay.resolve(2, {})).toThrow(/call 2 is not the pending call \(call 1 is\)/);
    relay.resolve(1, { url: "u" });
    await relay.next();
    expect(() => relay.resolve(1, {})).toThrow(/not the pending call/);
  });

  it("finishes at once for a run that makes no call", async () => {
    const relay = createPreviewRelay(async () => 42);
    expect(await relay.next()).toEqual({ kind: "done", value: 42 });
  });
});
