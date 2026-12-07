// PANT-2020: Heimdall lane selection, cap classification and failover.
// No real network: Heimdall is a fake fetch, credentials an injected resolver.
import { describe, expect, it, vi } from "vitest";
import {
  HeimdallClient,
  NoHealthyLaneError,
  classifyLaneFailure,
  fallbackProviders,
  orderCandidateLanes,
  resolveLaneCredential,
  routeThroughHeimdall,
  type HeimdallLane,
} from "../heimdall-router.js";

/** A test environment; ProcessEnv requires NODE_ENV in this repo's types. */
const testEnv = (vars: Record<string, string> = {}) => vars as unknown as NodeJS.ProcessEnv;

function lane(id: string, provider: string, extra: Partial<HeimdallLane> = {}): HeimdallLane {
  return { lane_id: id, provider, status: "up", credential_ref: `REF_${id.replace(/\W/g, "_")}`, effective_enabled: true, ...extra };
}

/** A fake Heimdall: serves `lanes`, a rotation, and records every call. */
function fakeHeimdall(lanes: HeimdallLane[], activeClaude: string | null = null) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
    if (method === "GET" && path === "/lanes") return json(200, lanes);
    if (method === "GET" && path === "/rotation/claude") return activeClaude ? json(200, { active_lane_id: activeClaude }) : json(404, { error: "unknown_provider" });
    if (method === "POST" && path === "/rotation/claude/rotate") return json(200, { active_lane_id: "next" });
    if (method === "PATCH" && path.startsWith("/lanes/")) return json(200, { ok: true });
    return json(404, { error: "not_found" });
  });
  return { client: new HeimdallClient("http://heimdall.test:4870/", fetchImpl as unknown as typeof fetch), calls };
}

describe("classifyLaneFailure", () => {
  it.each([
    ["You've hit your weekly limit · resets Fri 1pm (America/Chicago)", "cap", "out_of_credit"],
    ["You've hit your session limit · resets 3pm", "cap", "out_of_credit"],
    ["Claude AI usage limit reached|1765000000", "cap", "out_of_credit"],
    ["You've reached your Fable limit. Switch to another model to continue.", "cap", "out_of_credit"],
    ["Your credit balance is too low to access the Anthropic API", "billing", "out_of_credit"],
    ["You have exceeded your current quota", "cap", "out_of_credit"],
    ["rate_limit: Too Many Requests", "rate_limit", "degraded"],
    ["Failed to authenticate. API Error: 401 OAuth access token is invalid.", "auth", "down"],
  ])("%s -> %s", (message, kind, laneStatus) => {
    expect(classifyLaneFailure(message)).toEqual({ kind, laneStatus });
  });

  it("uses HTTP 429 and 402 when the text says nothing", () => {
    expect(classifyLaneFailure("error", 429)?.kind).toBe("rate_limit");
    expect(classifyLaneFailure("error", 402)?.kind).toBe("billing");
  });

  it("leaves request-level failures alone", () => {
    expect(classifyLaneFailure("did not include the expected structured output")).toBeNull();
    expect(classifyLaneFailure("invalid_request: prompt too long", 400)).toBeNull();
  });
});

describe("orderCandidateLanes", () => {
  it("puts the active Claude account first, then fallback providers in order, skipping unusable lanes", () => {
    const lanes = [
      lane("openai@a", "openai"),
      lane("claude@one", "claude"),
      lane("claude@capped", "claude", { status: "out_of_credit", effective_enabled: false }),
      lane("claude@two", "claude"),
      lane("gemini@a", "gemini"),
      lane("claude@nocred", "claude", { credential_ref: "" }),
      lane("ollama@a", "ollama"),
    ];
    const order = orderCandidateLanes(lanes, "claude@two", ["gemini", "openai"]).map((l) => l.lane_id);
    expect(order).toEqual(["claude@two", "claude@one", "gemini@a", "openai@a"]);
  });

  it("falls back to status when Heimdall sends no effective_enabled", () => {
    const lanes = [lane("claude@up", "claude", { effective_enabled: undefined }), lane("claude@down", "claude", { effective_enabled: undefined, status: "down" })];
    expect(orderCandidateLanes(lanes, null, []).map((l) => l.lane_id)).toEqual(["claude@up"]);
  });
});

describe("fallbackProviders", () => {
  it("defaults to gemini, anthropic, openai; honours a list and 'none'", () => {
    expect(fallbackProviders(testEnv({}))).toEqual(["gemini", "anthropic", "openai"]);
    expect(fallbackProviders(testEnv({ HEIMDALL_FALLBACK_PROVIDERS: "openai, bogus" }))).toEqual(["openai"]);
    expect(fallbackProviders(testEnv({ HEIMDALL_FALLBACK_PROVIDERS: "none" }))).toEqual([]);
  });
});

describe("resolveLaneCredential", () => {
  it("reads an env-var credential_ref from the environment without calling Pantheon", async () => {
    await expect(resolveLaneCredential("CLAUDE_TOKEN_A", testEnv({ CLAUDE_TOKEN_A: "sk-ant-oat01-x" }))).resolves.toBe("sk-ant-oat01-x");
  });
});

describe("routeThroughHeimdall", () => {
  const credentials: Record<string, string> = { REF_claude_one: "sk-ant-oat01-one", REF_claude_two: "sk-ant-oat01-two", REF_gemini_a: "gemini-key" };
  const resolveCredential = async (ref: string) => {
    const value = credentials[ref];
    if (!value) throw new Error(`no secret for ${ref}`);
    return value;
  };

  it("runs on the active Claude lane and touches nothing else when it succeeds", async () => {
    const { client, calls } = fakeHeimdall([lane("claude@one", "claude"), lane("claude@two", "claude")], "claude@two");
    const run = vi.fn(async (l: HeimdallLane, credential: string) => `${l.lane_id}:${credential.length}`);

    await expect(routeThroughHeimdall(run, { client, env: testEnv(), resolveCredential })).resolves.toBe("claude@two:16");
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("on a Claude cap: reports the exact text, rotates, and fails over across accounts then to Gemini", async () => {
    const { client, calls } = fakeHeimdall([lane("claude@one", "claude"), lane("claude@two", "claude"), lane("gemini@a", "gemini")], "claude@one");
    const run = vi.fn(async (l: HeimdallLane) => {
      if (l.provider === "claude") throw new Error(`gigradar: claude-code-harness query failed (success): You've hit your weekly limit · resets Fri 1pm`);
      return "from-gemini";
    });
    const warn = vi.fn();

    await expect(routeThroughHeimdall(run, { client, env: testEnv(), resolveCredential, warn })).resolves.toBe("from-gemini");
    expect(run.mock.calls.map(([l]) => l.lane_id)).toEqual(["claude@one", "claude@two", "gemini@a"]);
    const writes = calls.filter((c) => c.method !== "GET");
    expect(writes).toEqual([
      { method: "PATCH", path: "/lanes/claude%40one", body: { status: "out_of_credit", error: expect.stringContaining("weekly limit") } },
      { method: "POST", path: "/rotation/claude/rotate", body: undefined },
      { method: "PATCH", path: "/lanes/claude%40two", body: { status: "out_of_credit", error: expect.stringContaining("weekly limit") } },
      { method: "POST", path: "/rotation/claude/rotate", body: undefined },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("throws a request-level failure straight away without failing over or reporting", async () => {
    const { client, calls } = fakeHeimdall([lane("claude@one", "claude"), lane("gemini@a", "gemini")]);
    const run = vi.fn(async () => {
      throw new Error("did not include the expected structured output");
    });

    await expect(routeThroughHeimdall(run, { client, env: testEnv(), resolveCredential })).rejects.toThrow("expected structured output");
    expect(run).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("when every lane fails, names each lane and the provider's own words", async () => {
    const { client } = fakeHeimdall([lane("claude@one", "claude"), lane("claude@nosecret", "claude"), lane("gemini@a", "gemini")]);
    const run = vi.fn(async (l: HeimdallLane) => {
      throw new Error(l.provider === "claude" ? "You've hit your session limit · resets 3pm" : "429 Resource has been exhausted (e.g. check quota).");
    });

    const error = await routeThroughHeimdall(run, { client, env: testEnv(), resolveCredential }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoHealthyLaneError);
    const message = (error as Error).message;
    expect(message).toContain("claude@one: cap (You've hit your session limit · resets 3pm)");
    expect(message).toContain("claude@nosecret: credential unavailable (no secret for REF_claude_nosecret)");
    expect(message).toContain("gemini@a: rate_limit (429 Resource has been exhausted");
    expect(message).not.toContain("sk-ant-oat01");
  });

  it("says so when Heimdall has no usable lane", async () => {
    const { client } = fakeHeimdall([lane("claude@off", "claude", { effective_enabled: false })]);
    await expect(routeThroughHeimdall(vi.fn(), { client, env: testEnv(), resolveCredential })).rejects.toThrow(/no usable LLM lane/);
  });

  it("only warns when Heimdall bookkeeping fails, and still fails over", async () => {
    const lanes = [lane("claude@one", "claude"), lane("gemini@a", "gemini")];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if ((init?.method ?? "GET") === "GET" && path === "/lanes") return new Response(JSON.stringify(lanes));
      return new Response("boom", { status: 500 });
    });
    const client = new HeimdallClient("http://heimdall.test", fetchImpl as unknown as typeof fetch);
    const run = vi.fn(async (l: HeimdallLane) => {
      if (l.provider === "claude") throw new Error("You've hit your weekly limit");
      return "ok";
    });
    const warn = vi.fn();

    await expect(routeThroughHeimdall(run, { client, env: testEnv(), resolveCredential, warn })).resolves.toBe("ok");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("could not report claude@one"));
  });
});
