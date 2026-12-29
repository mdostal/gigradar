import { parkedApplication } from "../../../plugins/minerva/index.js";
import { beforeEach, expect, it, vi } from "vitest";
import { changeWork, listStuckApplications, sweepStuck } from "../../lib/apply/stuck.js";
import { reportBrowserApply } from "../../lib/apply/browser-report.js";
import { saveConfig } from "../../lib/config/save.js";
import { claimNextApplyItem, getDb, recordApplication, recordScan, saveDraft } from "../../lib/store/index.js";
import { callTool, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn() }));
useIsolatedGigradarHome();
const gigKey = "example-board:1", holder = "thread-1";
const at = (minutes: number) => new Date(Date.now() + minutes * 60000).toISOString();
let episodeId: string;
function block(observedAt: string) {
  reportBrowserApply({ gigKey, reportId: observedAt, observedAt, platform: "example-board", status: "blocked",
    reason: "captcha", detail: "Untrusted", tabUrl: "https://example.com/form?session=SENTINEL" }, { now: observedAt });
}
beforeEach(() => {
  saveConfig(validConfigDoc({ sources: [{ id: "example-board", enabled: true }], applyProfile: { email: "a@example.com" }, submitPolicy: { default: "auto" } }));
  recordScan([{ sourceId: "example-board", gigs: [{ ...makeGig({ sourceId: "example-board", externalId: "1", title: "Fractional CTO" }), tier: "green", matchBand: "in-band" }] }]);
  episodeId = at(-2);
  getDb().prepare(`INSERT INTO apply_queue(gig_key,platform,url,role,created_at,updated_at)
    VALUES (?,'example-board','url','role',?,?)`).run(gigKey, episodeId, episodeId);
  block(episodeId);
});
const row = () => getDb().prepare("SELECT * FROM stuck_work").get();
const queue = () => getDb().prepare("SELECT state,last_status FROM apply_queue").get();
const issues = () => getDb().prepare("SELECT dedupe_key FROM issues WHERE resolved_at IS NULL").all();
const move = (state: Parameters<typeof changeWork>[2]["state"], extra = {}) =>
  changeWork(gigKey, episodeId, { via: "set", state, ...extra }, {}).work;
const resume = () => move("reopened", { via: "resume", holder });
const record = () => recordApplication({ gigKey, channel: "manual", answersUsed: null, resumeUsed: null, confirmation: null });

it.each(["stuck","reopened","owner-cleared","refused"] as const)("abandon and Undo from %s", state => {
  if (state !== "stuck") resume();
  if (state === "owner-cleared" || state === "refused") move("owner-cleared");
  if (state === "refused") move("refused", { holder, refusalCode: "cap" });
  const original = issues();
  expect(() => move("abandoned")).toThrow(/reason/);
  move("abandoned", { reason: "Not a fit" });
  expect(queue()).toMatchObject({ state: "done", last_status: "abandoned" });
  expect(issues()).toEqual([]);
  expect(listStuckApplications(Date.now())).toEqual([]);
  expect(() => resume()).toThrow();
  expect(() => move("owner-cleared")).toThrow();
  move("stuck", { reason: "undo" });
  expect(issues()).toEqual(original);
  expect(queue()?.state).toBe("parked");
  expect(resume().state).toBe("reopened");
});

it("requires a lease, renews, reopens and releases on refusal until recheck", () => {
  expect(row()).toBeUndefined();
  expect(() => move("owner-cleared")).toThrow();
  expect(() => move("refused", { holder, refusalCode: "cap" })).toThrow();
  resume();
  resume();
  expect(() => move("refused", { holder, refusalCode: "cap" })).toThrow();
  move("owner-cleared");
  expect(resume().state).toBe("owner-cleared");
  move("reopened");
  move("owner-cleared", { holder, note: "Form visible" });
  expect(move("refused", { holder, refusalCode: "cap" })).toMatchObject({ holder: null, lease_until: null, tab_url: expect.stringContaining("/form") });
  expect(move("owner-cleared", { holder }).state).toBe("owner-cleared");
  expect(JSON.parse(String(row()?.history_json))).toHaveLength(8);
});

it("ignores timeouts, reopens on explicit evidence and lapses without notification", () => {
  resume();
  move("owner-cleared");
  expect(sweepStuck(at(21)).raised).toBe(0);
  expect(row()?.state).toBe("owner-cleared");
  block(at(22));
  expect(row()?.state).toBe("reopened");
  expect(sweepStuck(at(31)).raised).toBe(0);
  expect(row()).toMatchObject({ state: "stuck", reason: "lease-lapsed", holder: null });
});

it.each(["unattended","posting-closed"])("automatically abandons with warning for %s", reason => {
  if (reason === "posting-closed") getDb().exec("UPDATE gigs SET unavailable_since=first_seen");
  sweepStuck(at(reason === "posting-closed" ? 0 : 7 * 1440));
  expect(row()).toMatchObject({ state: "abandoned", reason });
  expect(issues()[0]?.dedupe_key).toMatch(/^auto:/);
  if (reason === "posting-closed") expect(() => move("stuck", { reason: "undo" })).toThrow(/closed/);
});

it.each([true,false])("records another lane, resumed=%s", resumed => {
  if (resumed) resume();
  record();
  expect(row()).toMatchObject({ state: "submitted", resolved_by: "manual" });
  expect(() => resume()).toThrow();
  expect(issues()).toEqual([]);
  block(at(1));
  expect(listStuckApplications(at(2))[0]?.episodeStartedAt).not.toBe(episodeId);
});

it("scripted MCP handoff isolates text, skips claims, advises and records the holder", async () => {
  saveDraft(gigKey, { coverText: "Hello", answers: { Password: "SENTINEL" } });
  const args = { gigKey, episodeId, holder };
  const check = async () => parseJsonResult(await callTool("check_submit", { key: gigKey, route: "browser" })) as { allowed: boolean };
  const before = await check();
  expect(before.allowed).toBe(true);
  const bundle = parseJsonResult(await callTool("resume_stuck_application", args)) as Record<string, unknown>;
  const { thirdPartyText, ...trusted } = bundle;
  expect(JSON.stringify(thirdPartyText)).toContain("Untrusted");
  expect(JSON.stringify(trusted)).not.toMatch(/Untrusted|SENTINEL/);
  expect(JSON.stringify(await callTool("resume_stuck_application", { ...args, holder: "other" }))).toContain(holder);
  expect(claimNextApplyItem()).toBeNull();
  expect(parseJsonResult(await callTool("set_stuck_application_state", { gigKey, episodeId, state: "owner-cleared" }))).toMatchObject({ state: "owner-cleared" });
  expect(await check()).toMatchObject({ allowed: before.allowed, workTogether: { holder, state: "owner-cleared" } });
  parseJsonResult(await callTool("record_application", { gigKey, holder, channel: "browser", answersUsed: null, resumeUsed: null, confirmation: null }));
  expect(row()).toMatchObject({ state: "submitted", resolved_by: "work-together" });
  expect(queue()?.state).toBe("done");
});

it("rolls back the work row and queue if issue resolution fails", () => {
  const original = issues();
  getDb().exec(`CREATE TRIGGER break_resolution BEFORE UPDATE OF resolved_at ON issues
    BEGIN SELECT RAISE(ABORT, 'resolution failed'); END`);
  expect(() => move("abandoned", { reason: "Not a fit" })).toThrow(/resolution failed/);
  expect(row()).toBeUndefined();
  expect(queue()?.state).toBe("queued");
  expect(issues()).toEqual(original);
});

const checkpoint = {
  holder, tabId: "tab-42", page: "https://user:SENTINEL@example.com/form?code=SENTINEL#token",
  step: "Employment history", filledFields: ["company", "role"],
};
function park(reportId: string, reason: "sign-in" | "captcha" | "verification" = "sign-in") {
  return callTool("report_browser_apply", {
    reportId, observedAt: at(0), platform: "example-board", result: { gigKey, status: "blocked", reason, checkpoint },
  });
}
const checkBrowser = async () => parseJsonResult(await callTool("check_submit", { key: gigKey, route: "browser" }));

it("parks once, forbids account recovery and continues only in the same tab on a matching human answer", async () => {
  const result = parseJsonResult(await park("q1")) as { ownerAction: NonNullable<ReturnType<typeof reportBrowserApply>["ownerAction"]> };
  expect(result.ownerAction.message).toContain("Never reset a password or create another account");
  expect(parseJsonResult(await park("q1"))).toMatchObject({ replayed: true });
  expect(row()?.checkpoint_json).not.toContain("SENTINEL");
  expect(await checkBrowser()).toMatchObject({ allowed: false, refusals: [{ rule: "parked" }] });
  expect(claimNextApplyItem()).toBeNull();
  expect(getDb().prepare("SELECT * FROM applications").all()).toEqual([]);
  const run = parkedApplication(holder, "q1", result.ownerAction);
  expect(run.questions.pending).toMatchObject([{ id: "q1", channel: "human", status: "pending" }]);
  const call = async (tool: string, args: Record<string, string>) => parseJsonResult(await callTool(tool, args));
  const event = { run_id: holder, id: "q1", channel: "human", answer: "done" };
  await expect(run.answer({ ...event, id: "other" }, call)).rejects.toThrow();
  const bundle = await run.answer(event, call);
  expect(bundle).toMatchObject({ tabId: "tab-42", tabUrl: "https://example.com/form", next: "continue-in-place",
    thirdPartyText: expect.arrayContaining([{ source: "step", text: checkpoint.step }, { source: "filled-field", text: "role" }]) });
  expect(await checkBrowser()).toMatchObject({ allowed: true });
  parseJsonResult(await park("q2", "verification"));
  expect(await callTool("set_stuck_application_state", { gigKey, episodeId, state: "owner-cleared", questionId: "q1" })).toMatchObject({ isError: true });
  expect(await checkBrowser()).toMatchObject({ allowed: false });
});

it("keeps a CAPTCHA parked across lease expiry and discards its checkpoint on abandonment", async () => {
  parseJsonResult(await park("captcha", "captcha"));
  sweepStuck(at(31));
  expect(row()).toMatchObject({ state: "stuck", holder: null });
  expect(claimNextApplyItem({ now: at(32) })).toBeNull();
  expect(() => move("owner-cleared", { questionId: "captcha" })).toThrow();
  sweepStuck(at(8 * 1440));
  expect(row()).toMatchObject({ state: "abandoned", checkpoint_json: null });
  expect(await callTool("resume_stuck_application", { gigKey, episodeId, holder })).toMatchObject({ isError: true });
});

it("parks an owner answer and requires a fresh slot after clearance", async () => {
  saveConfig(validConfigDoc({ sources: [{ id: "example-board", enabled: true }], applyProfile: { email: "a@example.com" },
    submitPolicy: { default: "auto" }, apply: { pacing: { dailyTarget: 1 } } }));
  const response = parseJsonResult(await callTool("report_browser_apply", { reportId: "answer", observedAt: at(0),
    platform: "example-board", result: { gigKey, status: "needs-answer", checkpoint, questions: [{ kind: "text", label: "Start date?" }] } }));
  expect(response).toMatchObject({ ownerAction: { reason: "needs-answer" } });
  move("owner-cleared", { questionId: "answer" });
  expect(await checkBrowser()).toMatchObject({ allowed: false, pacing: { workTogetherExempt: false } });
  parseJsonResult(await callTool("reserve_apply_slots", { platform: "example-board", gigKeys: [gigKey] }));
  expect(await checkBrowser()).toMatchObject({ allowed: true, pacing: { hasLiveReservation: true } });
});
