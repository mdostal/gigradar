// Best-fit role locking (#434). An employer with a rolling cap (#433), or
// one budgeted by `companySlots.defaultMaxOpenPerCompany`, has a few slots
// left. Instead of spending them on whichever role reached the queue first,
// every open role at that employer is ranked against its siblings, the best
// N are `locked` and the rest `waitlisted`. Only a locked role whose
// holdback has passed may be claimed or auto-fired; a waitlisted one waits,
// and is never evicted. Nothing here spends a slot: the cap is still
// enforced by evaluateCompanyCap() at claim and submit time.
//
// The plan is recomputed whenever something reads it (a claim, a rebalance,
// a submit decision), so a locked role that closes or is ignored hands its
// slot to the best waitlisted sibling on the next read.
import type { Config, CompanySlotBudgetConfig } from "../types.js";
import { getDb, withTransaction } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import {
  clearAutoCompanyRoleLocks,
  countOpenApplications,
  recordEmployerHold,
  getCompanyRoleLock,
  listActiveCompanyRoleLocks,
  listCompanyRoleLocks,
  listInFlightSlotKeys,
  listLockedCompanyKeys,
  listSlotCandidates,
  releaseCompanyRoleLocks,
  syncQueueForSlot,
  writeCompanyRoleLock,
  type CompanyRoleLock,
  type SlotCandidateRow,
  type SlotState,
} from "../store/company-slots.js";
import { effectiveAnnualPostedPay } from "../matching/posted-pay.js";
import { companyOccupancy } from "../store/company-occupancy.js";
import { evaluateCompanyCap } from "./company-caps.js";
import { canonicalCompanyKey } from "./dedupe.js";

type ConfigSource = Pick<Config, "apply">;
type Options = DbOption & { now?: string };

export const COMPANY_SLOT_DEFAULTS = {
  enabled: true,
  holdbackHours: 12,
  reserveBestFitSlots: 1,
  immediateReleaseFitScore: 0.85,
  autoPromoteWaitlisted: true,
} as const;

export function companySlotSettings(config: ConfigSource) {
  const own: CompanySlotBudgetConfig = config.apply?.companySlots ?? {};
  return {
    enabled: own.enabled ?? COMPANY_SLOT_DEFAULTS.enabled,
    holdbackHours: own.holdbackHours ?? COMPANY_SLOT_DEFAULTS.holdbackHours,
    reserveBestFitSlots: own.reserveBestFitSlots ?? COMPANY_SLOT_DEFAULTS.reserveBestFitSlots,
    immediateReleaseFitScore: own.immediateReleaseFitScore ?? COMPANY_SLOT_DEFAULTS.immediateReleaseFitScore,
    defaultMaxOpenPerCompany: own.defaultMaxOpenPerCompany,
    autoPromoteWaitlisted: own.autoPromoteWaitlisted ?? COMPANY_SLOT_DEFAULTS.autoPromoteWaitlisted,
  };
}

export interface SlotRole {
  gigKey: string;
  title: string;
  levelId: string | null;
  levelLabel: string | null;
  slotState: SlotState;
  lockSource: "auto" | "manual";
  slotRank: number;
  fitScore: number;
  /** The parts of fitScore, each 0-1. */
  fit: { match: number; tier: number; pay: number };
  annualPay: number | null;
  holdbackUntil: string | null;
  rationale: string;
}

export interface CompanySlotPlan {
  companyKey: string;
  /** False when the employer has no cap and no default budget, or the feature is off: every role is claimable. */
  budgeted: boolean;
  /** Where the budget came from. */
  budgetSource: "cap" | "default-max-open" | null;
  remainingSlots: number | null;
  reservedSlots: number;
  roles: SlotRole[];
  /** Roles being applied to right now: they already hold a slot (the cap counts them) and are not re-ranked. */
  inFlightGigKeys: string[];
}

const TIER_SCORE: Record<string, number> = { green: 1, yellow: 0.5, red: 0 };
const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Fit of one role against its siblings, 0-1: the match score (60%), the
 * tier (20%) and its posted pay relative to the best-paid sibling (20%).
 * Pay goes through effectiveAnnualPostedPay(), so a comp figure flagged as
 * an unverified anomaly (#432) counts as unknown, not as the top.
 */
function scoreRoles(rows: SlotCandidateRow[], config: ConfigSource, opts: DbOption & { readOnly?: boolean }) {
  const levels = config.apply?.priorityLevels ?? [];
  const ranks = new Map(levels.map((level, i) => [level.id, { levelId: level.id, levelLabel: level.label, rank: levels.length - i }]));
  const pays = new Map(rows.map((row) => {
    const gig = getGig(row.key, opts);
    return [row.key, gig ? effectiveAnnualPostedPay(gig) : null] as const;
  }));
  const topPay = Math.max(0, ...[...pays.values()].map((pay) => pay ?? 0));
  return rows.map((row) => {
    const annualPay = pays.get(row.key) ?? null;
    const fit = {
      match: row.matchScore ?? (row.tier ? TIER_SCORE[row.tier] ?? 0.5 : 0.5),
      tier: row.tier ? TIER_SCORE[row.tier] ?? 0.25 : 0.25,
      pay: topPay > 0 && annualPay ? annualPay / topPay : 0,
    };
    const level = ranks.get(row.levelId ?? "") ?? { levelId: null, levelLabel: null, rank: 0 };
    return { row, ...level, annualPay, fit, fitScore: round(0.6 * fit.match + 0.2 * fit.tier + 0.2 * fit.pay) };
  }).sort((a, b) => b.rank - a.rank || b.fitScore - a.fitScore || a.row.firstSeen.localeCompare(b.row.firstSeen) || a.row.key.localeCompare(b.row.key));
}

function plan(companyKey: string, rows: SlotCandidateRow[], config: ConfigSource, opts: Options & { now: string; dryRun?: boolean }): CompanySlotPlan {
  const db = opts.db ?? getDb();
  const { now } = opts;
  const settings = companySlotSettings(config);
  const occupancy = companyOccupancy(db, companyKey, now, config.apply?.stuckSlotHoldHours);
  const cap = evaluateCompanyCap(companyKey, config, { db, now, occupancy });
  const previous = new Map(listCompanyRoleLocks(companyKey, { db }).map((lock) => [lock.gigKey, lock]));
  const inFlight = [...new Set([...listInFlightSlotKeys(companyKey, { db }), ...occupancy.held])]
    .filter(key => !occupancy.released.has(key));
  const maxOpen = settings.defaultMaxOpenPerCompany;
  const openLeft = maxOpen == null ? Infinity : Math.max(0, maxOpen - countOpenApplications(companyKey, {
    db, now, pending: inFlight,
    since: cap.cap ? new Date(Date.parse(now) - cap.cap.windowDays * 86_400_000).toISOString() : undefined,
  }));
  const budget = !settings.enabled || cap.exemption ? null
    : cap.remaining != null && cap.remaining <= openLeft ? { source: "cap" as const, remaining: cap.remaining }
    : maxOpen != null ? { source: "default-max-open" as const, remaining: openLeft } : null;
  const candidates = budget ? rows.filter(row => !occupancy.held.has(row.key) && !occupancy.released.has(row.key)) : rows;
  const scored = scoreRoles(candidates, config, { db, readOnly: opts.dryRun });
  if (!budget) {
    if (!opts.dryRun) {
      clearAutoCompanyRoleLocks(db, companyKey);
      for (const { row } of scored) syncQueueForSlot(db, row.key, null, now);
    }
    return { companyKey, budgeted: false, budgetSource: null, remainingSlots: null, reservedSlots: 0, inFlightGigKeys: inFlight,
      roles: scored.map(({ row, annualPay, fit, fitScore, levelId, levelLabel }, i) => ({
        gigKey: row.key, title: row.title, levelId, levelLabel, slotState: "locked", lockSource: previous.get(row.key)?.lockSource ?? "auto",
        slotRank: i + 1, fitScore, fit, annualPay, holdbackUntil: null, rationale: cap.exemption ?? "Employer has no budget: every role may go",
      })) };
  }

  const isPinned = (key: string) => {
    const lock = previous.get(key);
    return lock?.lockSource === "manual" && lock.slotState !== "released";
  };
  const pinned = scored.filter(({ row }) => isPinned(row.key));
  const rest = scored.filter(({ row }) => !isPinned(row.key));
  // A pinned role being applied to right now still counts as a pin.
  const pinCount = pinned.length + inFlight.filter(isPinned).length;
  // The owner's pins replace the ranking: unpinned siblings wait until every pin has closed.
  const autoBudget = pinCount > 0 ? 0 : budget.remaining;
  const reserved = Math.min(settings.reserveBestFitSlots, autoBudget);
  const free = autoBudget - reserved;
  const holdbackEnd = (firstSeen: string) => new Date(Date.parse(firstSeen) + settings.holdbackHours * 3_600_000).toISOString();

  const roles: SlotRole[] = [];
  let locked = 0;
  let reserveUsed = 0;
  // Better-fitting roles still inside their holdback: each keeps a reserved slot from the roles ranked below it.
  let reserveWaiting = 0;
  const exhausted = cap.capReason ?? "held: open-at-once limit reached";
  for (const entry of pinned) {
    // Preserve the pin while capacity is exhausted. It takes precedence again on release.
    const full = budget.remaining === 0;
    roles.push({ levelId: entry.levelId, levelLabel: entry.levelLabel, gigKey: entry.row.key, title: entry.row.title,
      slotState: full ? "waitlisted" : "locked", lockSource: "manual", slotRank: 0,
      fitScore: entry.fitScore, fit: entry.fit, annualPay: entry.annualPay, holdbackUntil: null, rationale: full ? exhausted : "Locked by the owner" });
  }
  const released = [...occupancy.released].find(([key]) => previous.get(key)?.slotState === "locked");
  let promoted = false;
  let blocker: typeof scored[number] | undefined;
  for (const entry of rest) {
    const { row } = entry;
    const until = holdbackEnd(row.firstSeen);
    // With autoPromoteWaitlisted off, a role once waitlisted stays so until the owner locks it.
    const frozen = !settings.autoPromoteWaitlisted && previous.get(row.key)?.slotState === "waitlisted";
    let slotState: SlotState = "waitlisted";
    let rationale: string;
    if (budget.remaining === 0) {
      rationale = exhausted;
    } else if (frozen) {
      rationale = "Waitlisted; automatic promotion is off";
    } else if (locked < free) {
      locked += 1;
      slotState = "locked";
      rationale = `Rank ${locked} of ${budget.remaining} remaining slot(s)`;
    } else if (reserveUsed + reserveWaiting < reserved && (entry.fitScore >= settings.immediateReleaseFitScore || until <= now)) {
      reserveUsed += 1;
      slotState = "locked";
      rationale = entry.fitScore >= settings.immediateReleaseFitScore
        ? config.apply?.priorityLevels?.length ? "Strong fit uses a reserved slot"
          : `Fit ${entry.fitScore} clears ${settings.immediateReleaseFitScore}: uses a reserved slot`
        : "Reserved slot released: no better-fitting sibling arrived within the holdback window";
    } else if (reserveUsed + reserveWaiting < reserved) {
      reserveWaiting += 1;
      blocker ??= entry;
      rationale = `Next for a reserved slot once its holdback ends at ${until}, if no better-fitting sibling arrives`;
    } else {
      rationale = pinCount > 0 ? "The owner locked other roles at this employer"
        : reserveUsed < reserved ? "Slot reserved for a better-fitting sibling during the holdback window"
        : "A better-fitting sibling holds the slot";
    }
    if (slotState === "locked") {
      if (released && !promoted && previous.get(row.key)?.slotState !== "locked") {
        rationale = `released: the top role here is stuck (${released[1]})`;
        promoted = true;
      }
      blocker ??= entry;
    } else if (!frozen && blocker && blocker.rank > entry.rank) {
      rationale = `held: a higher-level role at this employer is open (${blocker.levelLabel})`;
    }
    roles.push({ levelId: entry.levelId, levelLabel: entry.levelLabel, gigKey: row.key, title: row.title, slotState, lockSource: "auto", slotRank: 0, fitScore: entry.fitScore,
      fit: entry.fit, annualPay: entry.annualPay, holdbackUntil: slotState === "locked" && cap.cap ? until : null, rationale });
  }
  roles.forEach((role, i) => { role.slotRank = i + 1; });

  if (!opts.dryRun) {
    // An in-flight role keeps its row (an owner pin included) for when its attempt ends without a submission.
    releaseCompanyRoleLocks(db, companyKey, new Set([...roles.map((role) => role.gigKey), ...inFlight]), now);
    for (const role of roles) {
      writeCompanyRoleLock(db, { gigKey: role.gigKey, companyKey, slotState: role.slotState, lockSource: role.lockSource,
        slotRank: role.slotRank, fitScore: role.fitScore, holdbackUntil: role.holdbackUntil, rationale: role.rationale }, now);
      const holding = role.holdbackUntil && role.holdbackUntil > now;
      if (role.slotState === "waitlisted" || holding) {
        const limit = budget.remaining > 0 ? "employer-sibling"
          : budget.source === "cap" ? "employer-cap" : "employer-open-at-once";
        recordEmployerHold(db, companyKey, role.gigKey, now, limit,
          holding ? "held: sibling holdback until " + role.holdbackUntil : role.rationale);
      }
      syncQueueForSlot(db, role.gigKey, { state: role.slotState, holdbackUntil: role.holdbackUntil }, now);
    }
  }
  return { companyKey, budgeted: true, budgetSource: budget.source, remainingSlots: budget.remaining, reservedSlots: reserved, roles,
    inFlightGigKeys: inFlight };
}

/**
 * Ranks one employer's open roles and locks the best that fit its remaining
 * budget. `dryRun` returns the same plan without writing locks or touching
 * the queue (get_company_slot_plan).
 */
export function planCompanySlots(company: string, config: ConfigSource, opts: Options & { dryRun?: boolean } = {}): CompanySlotPlan {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  const companyKey = canonicalCompanyKey(company);
  const run = () => {
    const rows = listSlotCandidates({ db, companyKeys: new Set([companyKey]) }).get(companyKey) ?? [];
    return plan(companyKey, rows, config, { db, now, dryRun: opts.dryRun });
  };
  return opts.dryRun ? run() : withTransaction(db, run);
}

/** Re-plans every employer with open roles or existing locks. Unbudgeted employers come back with `budgeted: false`. */
export function rebalanceAllCompanySlots(config: ConfigSource, opts: Options = {}): CompanySlotPlan[] {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  return withTransaction(db, () => {
    const candidates = listSlotCandidates({ db });
    const keys = new Set([...candidates.keys(), ...listLockedCompanyKeys({ db })]);
    return [...keys].sort().map((key) => plan(key, candidates.get(key) ?? [], config, { db, now }));
  });
}

export interface CompanySlotGate {
  allowed: boolean;
  companyKey: string;
  slotState: SlotState | null;
  holdbackUntil: string | null;
  reason: string | null;
}

/**
 * Whether a role may spend one of its employer's slots now. `plans` lets a
 * caller checking many roles plan each employer once.
 * `allowHoldback` lets a locked role through during its holdback (drafting
 * spends nothing; claiming and firing do).
 */
export function checkCompanySlot(gigKey: string, company: string | null | undefined, config: ConfigSource,
  opts: Options & { plans?: Map<string, CompanySlotPlan>; candidates?: () => Map<string, SlotCandidateRow[]>; dryRun?: boolean; allowHoldback?: boolean } = {}): CompanySlotGate {
  const companyKey = canonicalCompanyKey(company);
  const open = { allowed: true, companyKey, slotState: null, holdbackUntil: null, reason: null };
  if (!companyKey) return open;
  if (!companySlotSettings(config).enabled) return open;
  const now = new Date(opts.now ?? Date.now()).toISOString();
  let slotPlan = opts.plans?.get(companyKey);
  if (!slotPlan) {
    const options = { db: opts.db, now, dryRun: opts.dryRun };
    slotPlan = opts.candidates
      ? plan(companyKey, opts.candidates().get(companyKey) ?? [], config, options)
      : planCompanySlots(companyKey, config, options);
    opts.plans?.set(companyKey, slotPlan);
  }
  const role = slotPlan.roles.find((r) => r.gigKey === gigKey);
  if (!slotPlan.budgeted) return open;
  if (!role) {
    // Claimed already: the cap counts it as reserved, so the slot it was claimed with is its own.
    if (slotPlan.inFlightGigKeys.includes(gigKey)) return { ...open, slotState: "locked" };
    return { ...open, allowed: false, reason: `Not an open role at ${companyKey}: it holds no company slot` };
  }
  const base = { companyKey, slotState: role.slotState, holdbackUntil: role.holdbackUntil };
  if (role.slotState !== "locked") {
    if (role.rationale.startsWith("held:")) return { ...base, allowed: false, reason: role.rationale };
    const waiting = slotPlan.roles.filter((r) => r.slotState === "locked").length;
    return { ...base, allowed: false, reason: `Waitlisted behind ${waiting} better-fitting role(s) at ${companyKey}: ${role.rationale}` };
  }
  if (!opts.allowHoldback && role.holdbackUntil && role.holdbackUntil > now) {
    return { ...base, allowed: false, reason: `Holding until ${role.holdbackUntil} so sibling roles at ${companyKey} can compete` };
  }
  return { ...base, allowed: true, reason: null };
}

/**
 * The owner pins roles at one employer: each becomes a manual lock with no
 * holdback, and the employer's other roles are re-planned around them
 * (usually waitlisted). Pins survive every rebalance until the role closes
 * or is ignored. Returns the new plan.
 */
export function lockCompanyRoles(gigKeys: string[], config: ConfigSource, opts: Options = {}): CompanySlotPlan {
  const db = opts.db ?? getDb();
  const now = new Date(opts.now ?? Date.now()).toISOString();
  return withTransaction(db, () => {
    const companies = new Set(gigKeys.map((key) => {
      const gig = getGig(key, { db });
      if (!gig) throw new Error(`lock_company_roles: no gig with key "${key}"`);
      return canonicalCompanyKey(gig.company);
    }));
    if (companies.size !== 1 || companies.has("")) throw new Error("lock_company_roles: every role must be at the same, named employer");
    const [companyKey] = [...companies] as [string];
    const rows = listSlotCandidates({ db, companyKeys: companies }).get(companyKey) ?? [];
    const open = new Set(rows.map((row) => row.key));
    const closed = gigKeys.filter((key) => !open.has(key));
    if (closed.length > 0) throw new Error(`lock_company_roles: not open roles (applied, closed, ignored or in progress): ${closed.join(", ")}`);
    for (const key of gigKeys) {
      const existing: CompanyRoleLock | undefined = getCompanyRoleLock(key, { db });
      writeCompanyRoleLock(db, { gigKey: key, companyKey, slotState: "locked", lockSource: "manual", slotRank: existing?.slotRank ?? 0,
        fitScore: existing?.fitScore ?? 0, holdbackUntil: null, rationale: "Locked by the owner" }, now);
    }
    return plan(companyKey, rows, config, { db, now });
  });
}

/** What the daily brief shows about one role's slot. */
export interface CompanySlotMark {
  slotState: "locked" | "waitlisted";
  /** Waitlisted siblings behind the employer's locked roles. */
  waitlistedSiblings: number;
}

/**
 * The last stored plan, per role, for read-only surfaces (the daily brief).
 * Reads company_role_locks as the last claim or rebalance left it; plans nothing.
 */
export function companySlotMarks(opts: DbOption = {}): Map<string, CompanySlotMark> {
  const locks = listActiveCompanyRoleLocks(opts);
  const waitlisted = new Map<string, number>();
  for (const lock of locks) {
    if (lock.slotState === "waitlisted") waitlisted.set(lock.companyKey, (waitlisted.get(lock.companyKey) ?? 0) + 1);
  }
  return new Map(locks.map((lock) => [lock.gigKey, {
    slotState: lock.slotState === "locked" ? "locked" : "waitlisted",
    waitlistedSiblings: waitlisted.get(lock.companyKey) ?? 0,
  }]));
}
