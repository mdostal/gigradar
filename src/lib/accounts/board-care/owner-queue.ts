// Board care owner queue (#661): work only the owner can do (an interview,
// a test, a video, a sign-in, an agreement), each with the minutes it
// takes, why it matters and where to do it. At most three are offered at a
// time, so the list stays short enough to act on.
import { careItemId } from "./fixes.js";

export const OWNER_TASK_KINDS = ["sign-in", "interview", "test", "video", "agreement"] as const;
export type OwnerTaskKind = typeof OWNER_TASK_KINDS[number];
export const OWNER_QUEUE_SIZE = 3;

export interface OwnerTask {
  id: string;
  accountId: string;
  kind: OwnerTaskKind;
  title: string;
  minutes: number;
  why: string;
  url?: string;
  /** "setup": raised from the board's setup steps, so a check that reads them can see it gone. */
  source?: "setup";
}

const DEFAULTS: Record<OwnerTaskKind, { minutes: number; why: string }> = {
  "sign-in": { minutes: 5, why: "Signed out, so the site cannot be checked and its messages are missed." },
  interview: { minutes: 30, why: "The board holds the profile back from clients until its interview is done." },
  test: { minutes: 45, why: "A passed test unlocks matches or a badge clients filter on." },
  video: { minutes: 15, why: "Profiles with an introduction video are shown to more clients." },
  agreement: { minutes: 10, why: "The board will not send work until its agreement is signed." },
};

/** The owner task a board's setup step asks for, or undefined for a step anyone could complete. */
export function ownerTaskKind(step: string): OwnerTaskKind | undefined {
  if (/\b(sign|log)\s?-?in\b|\bre-?authenticat/i.test(step)) return "sign-in";
  if (/\binterview/i.test(step)) return "interview";
  if (/\b(test|assessment|quiz|skill check|vetting)\b/i.test(step)) return "test";
  if (/\bvideo\b/i.test(step)) return "video";
  if (/\b(agreement|contract|terms|nda|sign (the )?(msa|w-?9|w-?8))\b/i.test(step)) return "agreement";
  return undefined;
}

export function ownerTask(accountId: string, kind: OwnerTaskKind, title: string, extra: { minutes?: number; why?: string; url?: string; source?: "setup" } = {}): OwnerTask {
  return {
    id: careItemId(["owner", accountId, kind, title]),
    accountId, kind, title,
    minutes: extra.minutes ?? DEFAULTS[kind].minutes,
    why: extra.why ?? DEFAULTS[kind].why,
    ...(extra.url ? { url: extra.url } : {}),
    ...(extra.source ? { source: extra.source } : {}),
  };
}

/**
 * The tasks to offer now: sign-ins first (they unblock the checks), then
 * the quickest. Returns the rest as a count only.
 */
export function offerOwnerTasks(open: readonly OwnerTask[], size = OWNER_QUEUE_SIZE): { offered: OwnerTask[]; waiting: number } {
  const unique = [...new Map(open.map((t) => [t.id, t])).values()];
  const sorted = unique.sort((a, b) => Number(b.kind === "sign-in") - Number(a.kind === "sign-in")
    || a.minutes - b.minutes || a.accountId.localeCompare(b.accountId) || a.title.localeCompare(b.title));
  return { offered: sorted.slice(0, size), waiting: Math.max(0, sorted.length - size) };
}
