// Best-fit role locking and company slot budgeting (#434): which of an
// employer's open roles may spend its remaining application slots.
import { expect, it, vi } from "vitest";
import { saveConfig } from "../../lib/config/save.js";
import { enqueueGigForApply } from "../../lib/apply/apply-loop.js";
import { checkCompanySlot, lockCompanyRoles, planCompanySlots, rebalanceAllCompanySlots } from "../../lib/apply/company-slots.js";
import { nextApplyItem } from "../../lib/apply/queue.js";
import { getDb } from "../../lib/store/db.js";
import { listApplyQueue, recordApplication, recordScan, saveDraft } from "../../lib/store/index.js";
import { setStatus } from "../../lib/store/gigs.js";
import type { CompanySlotBudgetConfig } from "../../lib/types.js";
import { connectedClient, makeGig, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn() }));
useIsolatedGigradarHome();

const details = { channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null };

function seed(id: string, matchScore: number, company = "Coinbase, Inc.") {
  const sourceId = "board";
  recordScan([{ sourceId, gigs: [makeGig({ sourceId, externalId: id, title: "Role " + id, company,
    url: "https://job-boards.greenhouse.io/example/jobs/" + id })], isFullScan: false }]);
  const key = sourceId + ":" + id;
  saveDraft(key, { coverText: "I am applying for the advertised position.", answers: {} });
  getDb().prepare("UPDATE gigs SET match_score = ?, tier = NULL WHERE key = ?").run(matchScore, key);
  return key;
}

/** A 4-in-30-days employer with 2 slots used and six open roles, best first. */
function sixRoles(companySlots: CompanySlotBudgetConfig) {
  for (const id of ["sent1", "sent2"]) {
    recordApplication({ ...details, gigKey: seed(id, 0.5), submittedAt: new Date().toISOString() });
  }
  const roles = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4].map((score, i) => seed("r" + i, score));
  const config = { apply: { companyCaps: { coinbase: { maxApplications: 4, windowDays: 30 } }, companySlots } };
  return { roles, config };
}

const states = (plan: ReturnType<typeof planCompanySlots>) => Object.fromEntries(plan.roles.map((r) => [r.gigKey, r.slotState]));

it("locks only the top two of six roles with two slots left, and one when a reserve slot waits for a better fit", () => {
  const { roles, config } = sixRoles({ reserveBestFitSlots: 0 });
  const plan = planCompanySlots("Coinbase", config);
  expect(plan).toMatchObject({ budgeted: true, budgetSource: "cap", remainingSlots: 2, reservedSlots: 0 });
  expect(plan.roles.map((r) => r.gigKey)).toEqual(roles);
  expect(plan.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(roles.slice(0, 2));

  // Default reserve of 1: no role reaches 0.85, so only the best free slot is locked.
  const reserved = planCompanySlots("Coinbase", { apply: { ...config.apply, companySlots: {} } });
  expect(reserved.reservedSlots).toBe(1);
  expect(reserved.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(roles.slice(0, 1));
  expect(reserved.roles.filter((r) => r.slotState === "waitlisted")).toHaveLength(5);
  // A role that clears the threshold takes the reserved slot at once (fit of roles[1] is 0.6 * 0.8 + 0.2 * 0.25 = 0.53).
  const strong = planCompanySlots("Coinbase", { apply: { ...config.apply, companySlots: { immediateReleaseFitScore: 0.5 } } });
  expect(strong.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(roles.slice(0, 2));
  // So does the best remaining role once its holdback has passed with no better sibling.
  const later = new Date(Date.now() + 13 * 3_600_000).toISOString();
  const expired = planCompanySlots("Coinbase", { apply: { ...config.apply, companySlots: {} } }, { now: later });
  expect(expired.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(roles.slice(0, 2));
});

it("never claims or drafts a waitlisted role, and holds a locked one back during holdback", () => {
  const { roles, config } = sixRoles({ reserveBestFitSlots: 0, holdbackHours: 0 });
  for (const key of [...roles].reverse()) enqueueGigForApply(key, { config });
  planCompanySlots("Coinbase", config);
  const queue = Object.fromEntries(listApplyQueue().map((item) => [item.gigKey, item]));
  for (const key of roles.slice(2)) expect(queue[key]).toMatchObject({ state: "deferred", lastStatus: "company-slot-waitlisted" });
  for (const key of roles.slice(2)) {
    expect(checkCompanySlot(key, "Coinbase", config, { allowHoldback: true }).allowed).toBe(false);
  }

  const claimed = [0, 1, 2].map(() => nextApplyItem({ platform: "greenhouse", config }).item?.gigKey);
  expect(claimed.slice(0, 2).sort()).toEqual(roles.slice(0, 2).sort());
  expect(claimed[2]).toBeUndefined();

  // With a 12 hour holdback a freshly seen locked role may be drafted but not yet spent.
  const held = { apply: { ...config.apply, companySlots: { reserveBestFitSlots: 0, holdbackHours: 12 } } };
  getDb().exec("DELETE FROM apply_queue WHERE state = 'running'");
  const plan = planCompanySlots("Coinbase", held);
  const top = plan.roles.find((r) => r.slotState === "locked")!;
  expect(top.holdbackUntil).not.toBeNull();
  expect(checkCompanySlot(top.gigKey, "Coinbase", held)).toMatchObject({ allowed: false, slotState: "locked" });
  expect(checkCompanySlot(top.gigKey, "Coinbase", held, { allowHoldback: true }).allowed).toBe(true);
});

it("promotes the best waitlisted sibling when a locked role is ignored or closes, and never drops a waitlisted one", () => {
  const { roles, config } = sixRoles({ reserveBestFitSlots: 0, holdbackHours: 0 });
  for (const key of roles) enqueueGigForApply(key, { config });
  expect(states(planCompanySlots("Coinbase", config))[roles[2]!]).toBe("waitlisted");
  setStatus(roles[0]!, "ignored");
  getDb().prepare("UPDATE gigs SET unavailable_since = ? WHERE key = ?").run(new Date().toISOString(), roles[1]!);
  const [plan] = rebalanceAllCompanySlots(config);
  expect(plan!.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(roles.slice(2, 4));
  expect(listApplyQueue({ gigKey: roles[2]! })[0]).toMatchObject({ state: "queued", lastStatus: null });
  // The rest are still waiting: deferred on the queue, still open, with a lock row.
  for (const key of roles.slice(4)) {
    expect(listApplyQueue({ gigKey: key })[0]).toMatchObject({ state: "deferred", lastStatus: "company-slot-waitlisted" });
    expect(getDb().prepare("SELECT status FROM gigs WHERE key = ?").get(key)).toMatchObject({ status: "new" });
    expect(getDb().prepare("SELECT slot_state FROM company_role_locks WHERE gig_key = ?").get(key)).toMatchObject({ slot_state: "waitlisted" });
  }
  const released = getDb().prepare("SELECT slot_state FROM company_role_locks WHERE gig_key = ?").get(roles[0]!);
  expect(released).toMatchObject({ slot_state: "released" });
});

it("applies owner locks at once and keeps them through every rebalance", async () => {
  const { roles, config } = sixRoles({});
  saveConfig(validConfigDoc({ apply: config.apply, submitPolicy: { default: "auto" } }) as never);
  const { client, close } = await connectedClient();
  const call = async (name: string, args: Record<string, unknown>) =>
    parseJsonResult(await client.callTool({ name, arguments: args })) as ReturnType<typeof planCompanySlots>;
  try {
    const preview = await call("get_company_slot_plan", { company: "Coinbase" });
    expect(preview.roles).toHaveLength(6);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM company_role_locks").get()).toMatchObject({ n: 0 });

    const pinned = [roles[4]!, roles[5]!];
    const plan = await call("lock_company_roles", { gigKeys: pinned });
    expect(plan.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual(pinned);
    expect(plan.roles.find((r) => r.gigKey === roles[0])).toMatchObject({ slotState: "waitlisted" });
    expect(checkCompanySlot(roles[4]!, "Coinbase", config)).toMatchObject({ allowed: true, holdbackUntil: null });
    // Auto-fire refuses the waitlisted best match.
    const check = await client.callTool({ name: "check_submit", arguments: { key: roles[0]! } });
    expect(JSON.stringify(check.content)).toMatch(/Waitlisted behind 2/);

    const [again] = rebalanceAllCompanySlots(config);
    expect(states(again!)).toEqual(states(plan));
    expect(again!.roles.filter((r) => r.lockSource === "manual").map((r) => r.gigKey)).toEqual(pinned);

    const mixed = await client.callTool({ name: "lock_company_roles", arguments: { gigKeys: [roles[0]!, seed("x", 0.5, "Other")] } });
    expect(mixed.isError).toBe(true);
  } finally { await close(); }
});

it("leaves employers with no budget alone and can be switched off", () => {
  const roles = [seed("a", 0.9, "Uncapped Co"), seed("b", 0.2, "Uncapped Co")];
  const plan = planCompanySlots("Uncapped Co", { apply: { useBuiltInCompanyCaps: false } });
  expect(plan.budgeted).toBe(false);
  expect(roles.every((key) => checkCompanySlot(key, "Uncapped Co", { apply: {} }).allowed)).toBe(true);
  // A default open-application budget makes uncapped employers budgeted too.
  const budgeted = planCompanySlots("Uncapped Co", { apply: { companySlots: { defaultMaxOpenPerCompany: 1, reserveBestFitSlots: 0 } } });
  expect(budgeted).toMatchObject({ budgeted: true, budgetSource: "default-max-open", remainingSlots: 1 });
  expect(states(budgeted)).toEqual({ [roles[0]!]: "locked", [roles[1]!]: "waitlisted" });
  const { roles: capped, config } = sixRoles({ enabled: false });
  expect(capped.every((key) => checkCompanySlot(key, "Coinbase", config).allowed)).toBe(true);
});

it("lets a claimed role through the slot gate it was claimed with, so auto-fire can send it", async () => {
  const { roles, config } = sixRoles({ reserveBestFitSlots: 0, holdbackHours: 0 });
  saveConfig(validConfigDoc({ apply: config.apply, submitPolicy: { default: "auto" } }) as never);
  for (const key of roles.slice(0, 3)) enqueueGigForApply(key, { config });
  const claimed = nextApplyItem({ platform: "greenhouse", config }).item!.gigKey;
  expect(roles.slice(0, 2)).toContain(claimed);
  expect(checkCompanySlot(claimed, "Coinbase", config)).toMatchObject({ allowed: true, reason: null });
  const { client, close } = await connectedClient();
  try {
    const check = await client.callTool({ name: "check_submit", arguments: { key: claimed } });
    expect(JSON.stringify(check.content)).not.toMatch(/holds no company slot/);
  } finally { await close(); }
  // A role never claimed and no longer open still holds no slot.
  setStatus(roles[5]!, "ignored");
  expect(checkCompanySlot(roles[5]!, "Coinbase", config).allowed).toBe(false);
});

it("keeps an owner pin while the pinned role is being applied to and after it returns to the queue", () => {
  const { roles, config } = sixRoles({});
  for (const key of roles) enqueueGigForApply(key, { config });
  const pin = roles[5]!;
  lockCompanyRoles([pin], config);
  expect(nextApplyItem({ platform: "greenhouse", config }).item?.gigKey).toBe(pin);
  const lockRow = () => getDb().prepare("SELECT slot_state, lock_source FROM company_role_locks WHERE gig_key = ?").get(pin);

  const [during] = rebalanceAllCompanySlots(config);
  expect(lockRow()).toMatchObject({ slot_state: "locked", lock_source: "manual" });
  // The running pin still keeps unpinned siblings waiting.
  expect(during!.roles.every((r) => r.slotState === "waitlisted")).toBe(true);
  expect(during!.inFlightGigKeys).toEqual([pin]);

  // The attempt ended without a submission: the item is back on the queue, still pinned.
  getDb().prepare("UPDATE apply_queue SET state = 'queued' WHERE gig_key = ? AND state = 'running'").run(pin);
  const [after] = rebalanceAllCompanySlots(config);
  expect(lockRow()).toMatchObject({ slot_state: "locked", lock_source: "manual" });
  expect(after!.roles.filter((r) => r.slotState === "locked").map((r) => r.gigKey)).toEqual([pin]);
});

it("keeps the reserved slot for a better-fitting role in its holdback instead of giving it to an older, worse one", () => {
  const { roles, config } = sixRoles({});
  for (const key of roles) setStatus(key, "ignored");
  recordApplication({ ...details, gigKey: seed("sent3", 0.5), submittedAt: new Date().toISOString() });
  const fresh = seed("fresh", 0.8);
  const old = seed("old", 0.3);
  getDb().prepare("UPDATE gigs SET first_seen = ? WHERE key = ?").run(new Date(Date.now() - 48 * 3_600_000).toISOString(), old);

  const plan = planCompanySlots("Coinbase", config);
  expect(plan).toMatchObject({ remainingSlots: 1, reservedSlots: 1 });
  expect(states(plan)).toEqual({ [fresh]: "waitlisted", [old]: "waitlisted" });
  expect(plan.roles.find((r) => r.gigKey === fresh)!.rationale).toMatch(/Next for a reserved slot/);
  expect(checkCompanySlot(old, "Coinbase", config).allowed).toBe(false);

  // Once the fresh role's holdback passes with no better sibling, the slot is its.
  const later = new Date(Date.now() + 13 * 3_600_000).toISOString();
  expect(states(planCompanySlots("Coinbase", config, { now: later }))).toEqual({ [fresh]: "locked", [old]: "waitlisted" });
});
