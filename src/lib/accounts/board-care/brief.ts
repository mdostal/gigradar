// Board care in the daily brief (#661): what was fixed since yesterday,
// what needs the owner, today's sites, and any site not checked in the
// last 7 days. Pure.
import type { CareItem } from "../../store/board-care.js";
import type { PlannedFix } from "./fixes.js";
import { offerOwnerTasks, type OwnerTask } from "./owner-queue.js";
import type { DueToday, Rota } from "./rota.js";

export const UNCHECKED_AFTER_DAYS = 7;
const DAY_MS = 24 * 3600 * 1000;

export interface BoardCareBrief {
  enabled: true;
  today: string;
  careDay: boolean;
  /** The sites to check today, oldest rota date first. */
  due: DueToday["due"];
  deferred: number;
  /** Fixes applied and owner tasks done since `since`. */
  fixed: { accountId: string; text: string }[];
  needsOwner: {
    /** Changes waiting for approval, each with its exact text. */
    approvals: PlannedFix[];
    /** Fixes cleared to make and not made yet: the confirmed facts the owner's policy allows. */
    ready: PlannedFix[];
    /**
     * Fixes marked `approved` through `set_board_care_item_status`. Anyone
     * with the tool can set that mark, so it is not proof the owner said
     * yes (#751): they are never ready, and stay here until the owner
     * confirms and the fix is applied, or it is dismissed.
     */
    markedApproved: PlannedFix[];
    /** At most three owner-only tasks. */
    tasks: OwnerTask[];
    tasksWaiting: number;
  };
  /** Active sites with no check in the last 7 days (a site placed less than 7 days ago is not listed). */
  unchecked: { accountId: string; lastChecked: string | null }[];
  overCapacity: boolean;
}

export function boardCareBrief(input: {
  now: Date;
  /** Start of the window for `fixed` (the brief uses the start of yesterday). */
  since: string;
  rota: Rota;
  due: DueToday;
  lastChecked: ReadonlyMap<string, string>;
  items: readonly CareItem[];
}): BoardCareBrief {
  const cutoff = new Date(input.now.getTime() - UNCHECKED_AFTER_DAYS * DAY_MS).toISOString();
  const open = input.items.filter((i) => i.status === "open");
  const fixes = open.flatMap((i) => i.kind === "fix" ? [i.item] : []);
  const approved = input.items.flatMap((i) => i.kind === "fix" && i.status === "approved" ? [i.item] : []);
  const { offered, waiting } = offerOwnerTasks(open.flatMap((i) => i.kind === "owner" ? [i.item] : []));
  return {
    enabled: true,
    today: input.due.today,
    careDay: input.due.careDay,
    due: input.due.due,
    deferred: input.due.deferred.length,
    fixed: input.items
      .filter((i) => i.updatedAt >= input.since && (i.kind === "fix" ? i.status === "applied" : i.status === "done"))
      .map((i) => ({ accountId: i.item.accountId, text: i.kind === "fix" ? i.item.text : i.item.title })),
    needsOwner: {
      approvals: fixes.filter((f) => f.mode === "approve"),
      ready: fixes.filter((f) => f.mode === "apply"),
      markedApproved: approved,
      tasks: offered,
      tasksWaiting: waiting,
    },
    unchecked: input.rota.assignments
      .filter((a) => a.assignedAt <= cutoff && !((input.lastChecked.get(a.accountId) ?? "") >= cutoff))
      .map((a) => ({ accountId: a.accountId, lastChecked: input.lastChecked.get(a.accountId) ?? null })),
    overCapacity: input.rota.overCapacity,
  };
}
