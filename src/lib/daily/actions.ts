// What the owner has to do today, for one line of work (PANT-1910):
// questions to answer, captchas and codes, forms filled but not sent,
// interviews, deadlines, replies owed and follow-ups due. Read live from
// the stores that already hold each of these; nothing is copied.
//
// A line of work is a config group. An item belongs to a line when its gig
// matched that group; an item with no gig, or whose gig matched no
// configured group, goes to the first group so it is never left unseen.
import { listIssues } from "../notify/issues.js";
import { MAILBOX_ISSUE_SOURCE } from "../inbox/mailboxes.js";
import { listApplicationDue, type DueRules } from "../store/application-due.js";
import { listApplyQueue } from "../store/apply-queue.js";
import { listDailyActionAcks } from "../store/daily-briefs.js";
import { listGigs, type DbOption } from "../store/gigs.js";
import { isMailLink, listInboxFollowups } from "../store/inbox-followups.js";
import { listNeedsAnswer } from "../store/needs-answer.js";
import type { StoredGig } from "../store/types.js";
import type { WorkLine } from "./settings.js";

export type DailyActionKind = "question" | "verification" | "unsent" | "interview" | "deadline" | "reply" | "follow-up";

/** The order the page lists kinds in when two actions are due at the same time. */
export const DAILY_ACTION_KINDS: DailyActionKind[] = ["interview", "deadline", "verification", "question", "reply", "unsent", "follow-up"];

export interface DailyAction {
  /** Stable for as long as the action is the same one; a new deadline or message gives a new key. */
  key: string;
  kind: DailyActionKind;
  /** What to do, in one line. */
  title: string;
  detail?: string;
  gigKey: string | null;
  role?: string;
  company?: string;
  /** When it is due, or when it was raised for an action with no deadline. */
  at: string | null;
  /** True when `at` is a deadline that has passed, or a follow-up that is due. */
  overdue: boolean;
  /** Where the owner does it, when that is outside gigradar (the form, the mail thread). */
  url?: string;
  /** A needs-answer item: answered or dismissed in place. */
  question?: { id: number; fieldKind: string; options: string[] | null; reused: boolean; waiting: number };
  /** A parked application: marked sent or put back in the queue in place. */
  applyQueueId?: number;
  /** The form may already have been sent; check the site before choosing. */
  needsCheck?: boolean;
  /** An open issue: resolved in place. */
  issueId?: string;
  /** True when the action is completed by ticking it off (no store of its own records it done). */
  ackable: boolean;
}

/** Which line each gig belongs to; see the header comment. */
export function lineResolver(gigs: StoredGig[], lines: WorkLine[]): (gigKey: string | null | undefined) => string[] {
  const configured = new Set(lines.map((l) => l.id));
  const primary = lines[0]?.id;
  const byKey = new Map(gigs.map((g) => [g.key, g]));
  return (gigKey) => {
    const matched = (gigKey ? byKey.get(gigKey)?.matchedGroupIds : undefined)?.filter((id) => configured.has(id)) ?? [];
    return matched.length > 0 ? matched : primary ? [primary] : [];
  };
}

const VERIFICATION_TITLE = /human verification/i;

export interface ListDailyActionsInput {
  groupId: string;
  lines: WorkLine[];
  dueRules?: DueRules;
  now: Date;
  /** Reuse an already loaded gig list instead of reading it again. */
  gigs?: StoredGig[];
}

/** Every open action for one line, most urgent first. Ticked-off actions are left out. */
export function listDailyActions(input: ListDailyActionsInput, opts: DbOption = {}): DailyAction[] {
  const { groupId, lines, now } = input;
  const nowMs = now.getTime();
  const gigs = input.gigs ?? listGigs({}, opts);
  const linesOf = lineResolver(gigs, lines);
  const inLine = (gigKey: string | null | undefined) => linesOf(gigKey).includes(groupId);
  const acked = listDailyActionAcks(opts);
  const actions: DailyAction[] = [];

  for (const n of listNeedsAnswer({ status: "open" }, opts)) {
    const belongs = n.gigs.length === 0 ? inLine(null) : n.gigs.some((g) => inLine(g.gigKey));
    if (!belongs) continue;
    actions.push({
      key: `question|${n.id}`,
      kind: "question",
      title: n.question,
      detail: `${n.gigs.length} ${n.gigs.length === 1 ? "application is" : "applications are"} waiting on this answer`,
      gigKey: n.gigs[0]?.gigKey ?? null,
      at: n.createdAt,
      overdue: false,
      question: { id: n.id, fieldKind: n.kind, options: n.options, reused: n.scope !== "posting", waiting: n.gigs.length },
      ackable: false,
    });
  }

  const parked = listApplyQueue({}, opts).filter((i) => i.state === "parked");
  const parkedVerificationIds = new Set<number>();
  for (const item of parked) {
    if (item.lastStatus !== "needs-human" && item.lastStatus !== "filled") continue;
    if (item.lastStatus === "needs-human") parkedVerificationIds.add(item.id);
    if (!inLine(item.gigKey)) continue;
    const verification = item.lastStatus === "needs-human";
    actions.push({
      key: `apply|${item.id}|${item.lastStatus}`,
      kind: verification ? "verification" : "unsent",
      title: verification ? "Clear the captcha, sign-in or code on this form" : "This form is filled in but not sent",
      ...(item.lastNote ? { detail: item.lastNote } : {}),
      gigKey: item.gigKey,
      role: item.role,
      ...(item.company ? { company: item.company } : {}),
      at: item.updatedAt ?? null,
      overdue: false,
      url: item.url,
      applyQueueId: item.id,
      needsCheck: item.needsCheck,
      ackable: false,
    });
  }

  // A verification stop that is not a parked application (a source asking
  // for a person, say). The parked ones are already listed above.
  for (const issue of listIssues({ open: true }, opts)) {
    // A mailbox whose grant expired (#294) is the same kind of stop: only the owner can sign in again.
    if (!VERIFICATION_TITLE.test(issue.title) && issue.source !== MAILBOX_ISSUE_SOURCE) continue;
    const context = issue.context ?? {};
    const queueId = typeof context.applyQueueId === "number" ? context.applyQueueId : undefined;
    if (queueId !== undefined && parkedVerificationIds.has(queueId)) continue;
    const gigKey = typeof context.gigKey === "string" ? context.gigKey : null;
    if (!inLine(gigKey)) continue;
    const url = [context.blockedUrl, context.url].find((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
    actions.push({
      key: `issue|${issue.id}`,
      kind: "verification",
      title: issue.title,
      detail: issue.message,
      gigKey,
      at: issue.raisedAt,
      overdue: false,
      ...(url ? { url } : {}),
      issueId: issue.id,
      ackable: false,
    });
  }

  const mailGigKeys = new Set<string>();
  for (const mail of listInboxFollowups(gigs, true, opts)) {
    if (mail.gigKey) mailGigKeys.add(mail.gigKey);
    if (!inLine(mail.gigKey)) continue;
    actions.push({
      key: `mail|${mail.gmailUrl}|${mail.receivedAt}`,
      kind: "reply",
      title: mail.action || "Reply to this message",
      detail: [mail.subject, mail.sender].filter(Boolean).join(" · ") || undefined,
      gigKey: mail.gigKey,
      ...(mail.title ? { role: mail.title } : {}),
      ...(mail.company ? { company: mail.company } : {}),
      at: mail.receivedAt,
      overdue: false,
      ...(isMailLink(mail.gmailUrl) ? { url: mail.gmailUrl } : {}),
      ackable: true,
    });
  }

  for (const due of listApplicationDue(input.dueRules ?? {}, nowMs, opts)) {
    if (!inLine(due.gigKey)) continue;
    const subject = due.requestId ?? due.gigKey ?? due.title;
    const base = {
      gigKey: due.gigKey,
      role: due.title,
      ...(due.company ? { company: due.company } : {}),
      at: due.at,
    };
    const past = due.at !== null && Date.parse(due.at) < nowMs;
    if (due.kind === "scheduled") {
      actions.push({ ...base, key: `due|scheduled|${subject}|${due.at}`, kind: "interview", title: "Interview or call scheduled", overdue: false, ackable: true });
    } else if (due.kind === "assessment") {
      actions.push({
        ...base,
        key: `due|assessment|${subject}|${due.at ?? ""}`,
        kind: "deadline",
        title: due.at ? "Assessment due" : "Assessment requested",
        ...(due.briefing?.format ? { detail: due.briefing.format } : {}),
        overdue: past,
        ackable: true,
      });
    } else if (due.kind === "reply") {
      actions.push({ ...base, key: `due|reply|${subject}|${due.at}`, kind: "deadline", title: "Reply due", overdue: past, ackable: true });
    } else if (due.kind === "needs-reply") {
      // The mail thread itself is already listed, with its link.
      if (due.gigKey && mailGigKeys.has(due.gigKey)) continue;
      actions.push({ ...base, key: `due|needs-reply|${subject}|${due.at}`, kind: "reply", title: "They are waiting on your reply", overdue: false, ackable: true });
    } else if (due.kind === "waiting" && due.quiet) {
      actions.push({ ...base, key: `due|follow-up|${subject}|${due.at}`, kind: "follow-up", title: "No word since you applied: follow up", overdue: true, ackable: false });
    }
  }

  const order = new Map(DAILY_ACTION_KINDS.map((k, i) => [k, i]));
  return actions
    .filter((a) => !acked.has(a.key))
    .sort(
      (a, b) =>
        Number(b.overdue) - Number(a.overdue) ||
        (order.get(a.kind) ?? 0) - (order.get(b.kind) ?? 0) ||
        (a.at ?? "~").localeCompare(b.at ?? "~") ||
        a.key.localeCompare(b.key),
    );
}
