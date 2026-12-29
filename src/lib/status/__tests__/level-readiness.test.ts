// getLevelReadiness(): which settings stop levels from acting. Invented levels and figures only.
import { execFileSync } from "node:child_process";
import { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigSchema } from "../../config/schema.js";
import { at, useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { enqueueApplication, peekOrderedApplyItems } from "../../store/apply-queue.js";
import { recordScan, setPriorityLevel, setStatus } from "../../store/gigs.js";
import { writeProcessInstance, type ProcessInstance } from "../../store/process-runtime.js";
import type { UnleveledCause } from "../../matching/priority-level.js";
import type { Config, SubmitPolicyConfig } from "../../types.js";
import { ensureMatchingRules, MATCHING_RULES_VERSION } from "../../store/matching-rules.js";
import { registerCurrentProcess, resetCodeFreshnessCache } from "../code-freshness.js";
import { QUEUE_FILL_ISSUE } from "../../apply/queue-fill.js";
import { raiseIssue } from "../../notify/issues.js";
import { getLevelReadiness } from "../level-readiness.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

vi.mock("../../notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

const t = useTempDb("level-readiness");
const CHECK_IDS = [
  "levels-configured", "rules-current", "open-gigs-in-levels", "queued-gigs-in-levels", "queue-fill-on", "last-fill", "daily-target",
  "eligible-levels", "dry-run-off", "kill-switch-off", "current-build",
];

beforeEach(() => {
  resetCodeFreshnessCache();
  // A packaged build compares versions only, so no git state decides these tests.
  vi.stubEnv("GIGRADAR_PACKAGED", "1");
  vi.stubEnv("GIGRADAR_APP_VERSION", "9.9.9");
  ensureMatchingRules({ ...config(), sources: [], groups: [] } as unknown as Config, { db: t.db(), now: at(0) });
  // An install where the dashboard runs the current build. `current-build` never passes on an empty table.
  running({ role: "dashboard", pid: 5001 });
  filled({}, 0);
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetCodeFreshnessCache();
});

/** A program seen just now. The later the `minute`, the later it started. */
function running(extra: Partial<ProcessInstance>, minute = 0) {
  writeProcessInstance({
    id: String(extra.pid), role: "mcp", copyId: "copy", version: "9.9.9", commit: null, startedAt: at(minute),
    launchMode: "terminal", packaged: true, pid: 5000, clientName: null, ...extra,
  }, new Date().toISOString(), { db: t.db() });
}
/** A stored fill of the queue. */
function filled(added: Record<string, number>, minute: number) {
  t.db().prepare("INSERT INTO queue_fill_runs (ran_at, result_json) VALUES (?, ?)")
    .run(at(minute), JSON.stringify({ dryRun: false, added, leftOut: { limit: 2 }, topLeftOut: [] }));
}
const nothingRuns = () => t.db().exec("DELETE FROM process_instances");

function config(overrides: Partial<Config> = {}): Partial<Config> {
  return {
    apply: {
      priorityLevels: [
        { id: "lead", label: "Lead", rate: { atLeast: 271, unit: "hour" } },
        { id: "steady", label: "Steady", rate: { atLeast: 163_000, unit: "year" } },
      ],
      pacing: { dailyTarget: 37, levelCeilings: { lead: 29 } },
      queueFill: { enabled: true },
    },
    submitPolicy: { default: "auto", eligibleLevels: { auto: ["lead"] } },
    ...overrides,
  };
}
const policy = (submitPolicy: SubmitPolicyConfig) => config({ submitPolicy });

function addGig(id: string, levelId: string | null = null, cause?: UnleveledCause) {
  recordScan([{ sourceId: "src", isFullScan: false, gigs: [{ sourceId: "src", externalId: id, title: `Engineer ${id}`, company: `Example ${id}`, url: `https://example.com/${id}` }] }], { db: t.db(), now: at(0) });
  setPriorityLevel(`src:${id}`, { levelId, reasons: [], source: "rule", cause }, { db: t.db() });
}
function enqueue(id: string, state = "queued", platform = "greenhouse") {
  const { item } = enqueueApplication({ gigKey: `src:${id}`, platform, url: `https://example.com/${id}`, company: `Example ${id}`, role: `Engineer ${id}` }, { db: t.db(), now: at(0) });
  t.db().prepare("UPDATE apply_queue SET state = ? WHERE id = ?").run(state, item.id);
}
const read = (c: Partial<Config> = config()) => getLevelReadiness(c, { db: t.db() });
const failing = (c?: Partial<Config>) => read(c).checks.filter((check) => !check.ok).map((check) => check.id);
const check = (id: string, c?: Partial<Config>) => read(c).checks.find((entry) => entry.id === id);

describe("getLevelReadiness", () => {
  it("names the missing levels and daily target on an empty config, each with a setting and a fix", () => {
    const result = read({});
    expect(result.ready).toBe(false);
    expect(result.checks.map((entry) => entry.id)).toEqual(CHECK_IDS);
    expect(result.checks.find((c) => c.id === "levels-configured")).toMatchObject({ ok: false, setting: "apply.priorityLevels", fix: expect.stringMatching(/\w/) });
    expect(result.checks.find((c) => c.id === "daily-target")).toMatchObject({ ok: false, setting: "apply.pacing.dailyTarget", why: expect.stringMatching(/never reserved/), fix: expect.stringMatching(/\w/) });
    expect(result).toMatchObject({ counts: [{ levelId: null, openGigs: 0, queued: 0 }], causes: {} });
    for (const entry of result.checks.filter((c) => !c.ok)) {
      expect(entry.setting, entry.id).not.toBe("");
      expect(entry.why, entry.id).not.toBe("");
      expect(entry.fix, entry.id).not.toBe("");
    }
  });

  it("is ready when levels, target, gigs, queue, eligible levels, policy and build are all in place", () => {
    addGig("a", "lead");
    enqueue("a");
    running({ pid: 5002, clientName: "client-one" }, 1);
    expect(failing()).toEqual([]);
    expect(read()).toMatchObject({ ready: true, checks: CHECK_IDS.map((id) => ({ id, ok: true })) });
  });

  it("counts the gigs in the pay not posted position apart from the levels", () => {
    addGig("green", null, "no-rate");
    addGig("yellow", null, "no-rate");
    t.db().prepare("UPDATE gigs SET tier = 'green' WHERE key = 'src:green'").run();
    enqueue("green");
    expect(read().payNotPosted).toEqual({ openGigs: 1, queued: 1 });
    expect(read().counts.at(-1)).toEqual({ levelId: null, openGigs: 2, queued: 1 });
    expect(read({}).payNotPosted).toEqual({ openGigs: 0, queued: 0 });
  });

  it("fails only the setting that is missing", () => {
    addGig("a", "lead");
    enqueue("a");
    expect(failing(config({ apply: { ...config().apply, pacing: undefined } }))).toEqual(["daily-target"]);
    expect(failing(policy({ default: "auto", eligibleLevels: { auto: ["lead"] }, dryRun: true }))).toEqual(["dry-run-off"]);
    expect(failing(config({ autoFire: { killSwitch: true, rules: [] } }))).toEqual(["kill-switch-off"]);
    expect(check("dry-run-off", policy({ default: "manual", dryRun: true }))?.setting).toBe("submitPolicy.dryRun");
    expect(check("kill-switch-off")?.setting).toBe("autoFire.killSwitch");
  });

  it.each<[string, SubmitPolicyConfig | undefined, boolean, string?]>([
    ["manual with no override", { default: "manual" }, true],
    ["on-approval with a manual override", { default: "on-approval", overrides: [{ tier: "red", mode: "manual" }] }, true],
    ["auto without eligible levels", { default: "auto" }, false, "submitPolicy.eligibleLevels.auto"],
    ["auto with an empty list", { default: "auto", eligibleLevels: { auto: [] } }, false, "submitPolicy.eligibleLevels.auto"],
    ["auto naming only a level that is gone", { default: "auto", eligibleLevels: { auto: ["old"] } }, false, "submitPolicy.eligibleLevels.auto"],
    ["graduated with levels for auto only", { default: "graduated", eligibleLevels: { auto: ["lead"] } }, false, "submitPolicy.eligibleLevels.graduated"],
    ["manual with an auto override", { default: "manual", overrides: [{ tier: "green", mode: "auto" }] }, false, "submitPolicy.eligibleLevels.auto"],
    ["manual with an auto override and eligible levels", { default: "manual", overrides: [{ tier: "green", mode: "auto" }], eligibleLevels: { auto: ["steady"] } }, true],
    ["no policy, which means graduated", undefined, false, "submitPolicy.eligibleLevels.graduated"],
  ])("eligible-levels: %s", (_name, submitPolicy, ok, setting) => {
    expect(check("eligible-levels", config({ submitPolicy }))).toMatchObject({ ok, ...(setting && { setting }) });
  });

  it("eligible-levels: with no policy, the settings named in the fix make a valid config", () => {
    const fix = check("eligible-levels", config({ submitPolicy: undefined }))!.fix;
    const named = fix.match(/submitPolicy(?:\.\w+)+/g);
    const submitPolicy = {
      ...(named?.includes("submitPolicy.default") && { default: "graduated" }),
      ...(named?.includes("submitPolicy.eligibleLevels.graduated") && { eligibleLevels: { graduated: ["lead"] } }),
    } as SubmitPolicyConfig;
    const fixed = config({
      submitPolicy,
      profile: { name: "Ada", roles: ["Engineer"], skills: ["TypeScript"], timezone: "America/Chicago" },
      sources: [],
      groups: [{ id: "g", label: "G", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
        { id: "p", label: "P", types: ["contract"], minRate: 100, highRate: 250, maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour" },
      ] } }] as unknown as Config["groups"],
    });
    expect(ConfigSchema.safeParse(fixed).error?.issues ?? []).toEqual([]);
    expect(check("eligible-levels", fixed)?.ok).toBe(true);
    // A policy that exists already has its default.
    expect(check("eligible-levels", policy({ default: "auto" }))?.fix).not.toContain("submitPolicy.default");
  });

  it("counts open gigs and waiting rows per level, and why the rest have none", () => {
    addGig("a", "lead");
    addGig("b", "lead");
    addGig("c", null, "unknown-type");
    addGig("d", null, "unknown-type");
    addGig("e", null, "no-rate");
    addGig("removed", "old");
    enqueue("a");
    enqueue("b", "deferred");
    enqueue("c");
    for (const state of ["parked", "done", "running"]) {
      addGig(state, "steady");
      enqueue(state, state);
    }
    expect(read()).toMatchObject({
      counts: [
        { levelId: "lead", openGigs: 2, queued: 2 },
        { levelId: "steady", openGigs: 3, queued: 0 },
        { levelId: null, openGigs: 4, queued: 1 },
      ],
      causes: { "unknown-type": 2, "no-rate": 1, unknown: 1 },
    });
  });

  it("leaves closed gigs out of both counts, by the same rule as the batch", () => {
    for (const id of ["open", "archived", "applied", "gone"]) {
      addGig(id, "lead");
      enqueue(id);
    }
    setStatus("src:archived", "archived", { db: t.db() });
    setStatus("src:applied", "applied", { db: t.db() });
    t.db().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = 'src:gone'").run(at(1));
    expect(read().counts[0]).toEqual({ levelId: "lead", openGigs: 1, queued: 1 });
    expect(peekOrderedApplyItems({ now: at(2) }, { db: t.db() }).items.map(({ item }) => item.gigKey)).toEqual(["src:open"]);

    // A closed gig's row that needs a check is still handed out, but its gig is not open.
    t.db().prepare("UPDATE apply_queue SET needs_check = 1 WHERE gig_key = 'src:archived'").run();
    expect(read().counts[0]).toMatchObject({ queued: 1 });

    setStatus("src:open", "archived", { db: t.db() });
    expect(failing()).toEqual(["open-gigs-in-levels", "queued-gigs-in-levels"]);
  });

  it("rules-current fails until the matching rules have run, and shows the last counts", () => {
    addGig("a", "steady");
    enqueue("a");
    expect(check("rules-current")).toMatchObject({ ok: true, fix: "" });
    t.db().prepare("UPDATE matching_rules_runs SET version = ?").run(MATCHING_RULES_VERSION - 1);
    expect(failing()).toEqual(["rules-current"]);
    expect(check("rules-current")?.fix).toMatch(/scheduler|scan/);
    t.db().exec("DELETE FROM matching_rules_runs");
    expect(failing()).toEqual(["rules-current"]);
    expect(read().rules).toBeNull();

    t.db().prepare("INSERT INTO matching_rules_runs (version, ran_at, before_json, after_json, kept_manual) VALUES (?, ?, ?, ?, ?)")
      .run(MATCHING_RULES_VERSION, at(5), '{"(no level)":3}', '{"lead":2,"(no level)":1}', 4);
    expect(read().rules).toEqual({ version: MATCHING_RULES_VERSION, ranAt: at(5), before: { "(no level)": 3 }, after: { lead: 2, "(no level)": 1 }, keptManual: 4 });
  });

  it("says whether the queue fills itself and what the last fill did", async () => {
    addGig("a", "lead");
    enqueue("a");
    filled({ lead: 3 }, 5);
    expect(failing()).toEqual([]);
    expect(read().lastFill).toEqual({ ranAt: at(5), dryRun: false, added: { lead: 3 }, leftOut: { limit: 2 }, topLeftOut: [] });
    for (const queueFill of [undefined, { enabled: false }]) {
      expect(failing(config({ apply: { ...config().apply, queueFill } }))).toEqual(["queue-fill-on"]);
    }
    await raiseIssue({ severity: "warning", source: QUEUE_FILL_ISSUE, title: "x", message: "x" }, { db: t.db() });
    expect(failing()).toEqual(["last-fill"]);
    t.db().exec("DELETE FROM issues; DELETE FROM queue_fill_runs");
    expect(failing()).toEqual(["last-fill"]);
    expect(read().lastFill).toBeNull();
  });

  it("does not count gigs without a level as progress", () => {
    addGig("a", null, "no-match");
    enqueue("a");
    expect(failing()).toEqual(["open-gigs-in-levels", "queued-gigs-in-levels"]);
  });

  it("names a client on different code, with its process number, start time and restart step, also when it is the only one", () => {
    addGig("a", "lead");
    enqueue("a");
    running({ pid: 5002, version: "1.0.0", clientName: "client-one", startedAt: at(-7) });
    expect(failing()).toEqual(["current-build"]);
    const { why, fix } = check("current-build")!;
    for (const part of ["different code", "mcp", "client-one", "5002", at(-7), "5001"]) expect(why).toContain(part);
    expect(why).not.toMatch(/older/i);
    expect(fix).toContain("Restart your MCP client");
  });

  it("lists every program that was seen when all run the same code", () => {
    running({ pid: 5002, clientName: "client-one" }, 1);
    running({ pid: 5003, clientName: "client-two" }, 2);
    running({ role: "scheduler", pid: 5004 }, 3);
    const { ok, why } = check("current-build")!;
    expect(ok).toBe(true);
    for (const pid of ["5001", "5002", "5003", "5004"]) expect(why).toContain(pid);
  });

  it("on an empty table names only the program that answers, does not pass and does not claim that all run the current code", () => {
    nothingRuns();
    expect(check("current-build")).toMatchObject({ ok: false, why: expect.stringMatching(/No running program was seen/), fix: expect.stringMatching(/\w/) });
    const self = registerCurrentProcess("mcp", { db: t.db() });
    const alone = check("current-build")!;
    // Its own row is a sign of life, so the check can pass, but only for itself.
    expect(alone).toMatchObject({ ok: true, why: expect.stringMatching(/Only the program that answers was seen/) });
    nothingRuns();
    const unseen = check("current-build")!;
    expect(unseen).toMatchObject({ ok: false, why: expect.stringMatching(/Only the program that answers was seen/) });
    for (const { why } of [alone, unseen]) {
      expect(why).toContain(String(self.pid));
      expect(why).not.toMatch(/every|all /i);
    }
  });

  it("uses no network: git is asked only for the local commit, and nothing connects", () => {
    // A checkout with an upstream, so asking about the remote would reach `git fetch`.
    vi.stubEnv("GIGRADAR_PACKAGED", "");
    vi.stubEnv("GIGRADAR_TAURI", "");
    vi.stubEnv("TAURI_ENV_PLATFORM", "");
    const git = vi.mocked(execFileSync).mockReset().mockImplementation((_file, args) => (args?.includes("@{u}") ? "origin/dev" : "abc123def456"));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(() => { throw new Error("no network"); });
    try {
      addGig("a", "lead");
      enqueue("a");
      expect(read().ready).toBe(true);
      expect(git.mock.calls.map(([file, args]) => [file, args])).toEqual([["git", ["rev-parse", "--short=12", "HEAD"]]]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      git.mockReset();
      fetchSpy.mockRestore();
      connect.mockRestore();
    }
  });

  it("returns no threshold, floor, ceiling or target figure", () => {
    nothingRuns(); // a process number or start time is a figure, but not one of these
    addGig("a", "lead");
    addGig("b", null, "below-floors");
    const c = config({ groups: [{ id: "g", label: "G", needs: { freshStageOnly: false, remoteOnly: false, engagementProfiles: [
      { id: "p", label: "P", types: ["contract"], minRate: 187, privateFloor: 211, highRate: 319, maxHours: 23, maxHoursAtHighRate: 41, rateUnit: "hour" },
    ] } }] as unknown as Config["groups"] });
    for (const variant of [c, { ...c, submitPolicy: undefined }, { ...c, submitPolicy: { default: "auto", dailyCap: 17, dryRun: true } as SubmitPolicyConfig }]) {
      const { counts, ...rest } = read(variant);
      expect(rest.checks).toHaveLength(CHECK_IDS.length);
      for (const figure of ["271", "163000", "163,000", "37", "29", "187", "211", "319", "23", "41", "17"]) {
        expect(JSON.stringify({ counts, ...rest })).not.toContain(figure);
      }
      // Beyond the counts, the text holds no figure at all.
      expect(JSON.stringify(rest.checks)).not.toMatch(/\d/);
    }
  });

  it("writes nothing, even when a stored gig's reasons cannot be read", async () => {
    addGig("a", "lead");
    addGig("broken", "lead");
    enqueue("a");
    t.db().prepare("UPDATE gigs SET priority_reasons = '{' WHERE key = 'src:broken'").run();
    const tables = t.db().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
    const snapshot = () => [
      t.db().prepare("SELECT total_changes() AS n").get(),
      ...tables.map((name) => t.db().prepare(`SELECT * FROM "${name}"`).all()),
    ];
    const before = snapshot();
    expect(read().counts[0]).toEqual({ levelId: "lead", openGigs: 1, queued: 1 });
    await Promise.resolve();
    expect(snapshot()).toEqual(before);
  });
});
