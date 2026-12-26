// What the owner has to do today, for one line of work (PANT-1910):
// questions to answer, captchas and codes, forms filled but not sent,
// interviews, deadlines, replies owed and follow-ups due. Read live from
// the stores that already hold each of these; nothing is copied.
//
// A line of work is a config group. An item belongs to a line when its gig
// matched that group; an item with no gig, or whose gig matched no
// configured group, goes to the first group so it is never left unseen.
import { hasSchedulingReply, listSchedulingRequests } from "../scheduling/requests.js";
import { interviewNotesHref, mailRoundEvidence, roundActionLink } from "../apply/interview-notes-links.js";
import { listPipeline } from "../apply/interview-rounds.js";
import { listIssues } from "../notify/issues.js";
import { MAILBOX_ISSUE_SOURCE } from "../inbox/mailboxes.js";
import { listApplicationDue, type ApplicationDueItem, type DueRules } from "../store/application-due.js";
import { listApplyQueue } from "../store/apply-queue.js";
import { listDailyActionAcks } from "../store/daily-briefs.js";
import { listGigs, type DbOption } from "../store/gigs.js";
import { isMailLink, listInboxFollowups, mailThreadUrl } from "../store/inbox-followups.js";
import type { StoredInterviewRound } from "../store/interview-rounds.js";
import { ROUND_TYPE_LABELS } from "../store/round-types.js";
import { listNeedsAnswer } from "../store/needs-answer.js";
import { closedStages, listAvenues } from "../store/avenues.js";
import type { StoredGig } from "../store/types.js";
import { localDay, type WorkLine } from "./settings.js";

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
  /** Prep for an interview, call or assessment. */
  prep?: { href?: string; missing: boolean; stage?: string };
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
  weeklyReview?: ApplicationDueItem["reviewAction"];
  scheduling?: { id: number; draft: string | null; canApprove: boolean; deliveryUncertain: boolean };
  /** An assessment invite's verdict under the owner's policy, and the drafted reply to a declined one (PANT-1966). */
  assessment?: {
    requestId: string;
    verdict: "take" | "decline" | "ask";
    reasons: string[];
    draft: string | null;
    /** True when the reply approval policy allows sending the draft on approval. */
    canApprove: boolean;
    deliveryUncertain: boolean;
  };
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

function roundForDue(due: ApplicationDueItem, rounds: StoredInterviewRound[]): StoredInterviewRound | undefined {
  const candidates = rounds.filter((round) => due.kind !== "assessment" || round.type === "assessment");
  const mailEvidence = due.source === "mail" ? mailRoundEvidence(due.evidence) : undefined;
  const sameMail = candidates.filter((round) => mailEvidence && round.evidence === mailEvidence);
  if (sameMail.length === 1) return sameMail[0];
  const sameTime = candidates.filter((round) => due.at && Date.parse(round.startsAt ?? "") === Date.parse(due.at));
  if (sameTime.length === 1) return sameTime[0];
  if (due.kind === "assessment" && candidates.length === 1 && !candidates[0]?.startsAt) return candidates[0];
}

function prepFor(gigKey: string, round?: StoredInterviewRound): DailyAction["prep"] {
  if (!round) return { href: `/gigs/${encodeURIComponent(gigKey)}/interview`, missing: true };
  return { href: interviewNotesHref(gigKey, round.id), missing: !round.prep, stage: ROUND_TYPE_LABELS[round.type] };
}

const VERDICT_LABELS = { take: "take it", decline: "decline", ask: "your call" } as const;

export interface ListDailyActionsInput {
  groupId: string;
  lines: WorkLine[];
  dueRules?: DueRules;
  now: Date;
  /** Reuse an already loaded gig list instead of reading it again. */
  gigs?: StoredGig[];
  schedulingApproval?: boolean;
  /** The owner's assessment policy and zone: verdicts on assessment invites (PANT-1966). */
  assessmentPolicy?: import("../types.js").AssessmentPolicy;
  timezone?: string;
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

  const byGigUrl = (key: string | null) => gigs.find((gig) => gig.key === key)?.url;
  const schedulingThreads = new Set<string>();
  for (const item of listSchedulingRequests(opts)) {
    if (hasSchedulingReply(item, opts) || !inLine(item.gigKey)) continue;
    const url = item.channel === "mail" ? mailThreadUrl(item.account, item.threadId) : byGigUrl(item.gigKey);
    if (url) schedulingThreads.add(url);
    actions.push({
      key: `scheduling|${item.id}`, kind: "reply", title: "Reply to a scheduling request",
      detail: item.sender || undefined, gigKey: item.gigKey, at: new Date(item.receivedAt).toISOString(),
      overdue: nowMs - item.receivedAt >= 86_400_000, ackable: false,
      url: url && isMailLink(url) ? url : undefined,
      scheduling: {
        id: item.id, draft: item.draft, deliveryUncertain: item.state === "sending" || item.state === "check-send",
        canApprove: Boolean(input.schedulingApproval && item.state === "drafted" && item.channel === "mail" && isMailLink(url ?? "")),
      },
    });
  }

  const mailGigKeys = new Set<string>();
  for (const mail of listInboxFollowups(gigs, true, opts)) {
    if (mail.gigKey) mailGigKeys.add(mail.gigKey);
    if (!inLine(mail.gigKey) || schedulingThreads.has(mail.gmailUrl)) continue;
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

  const pipeline = listPipeline({ ...opts, now: now.toISOString() }).filter((entry) => inLine(entry.gigKey));
  const openRounds = new Map(pipeline.map((entry) => [
    entry.gigKey, entry.rounds.filter((round) => !round.outcome && !round.debriefedAt),
  ]));
  const listedRounds = new Set<number>();
  for (const due of listApplicationDue(input.dueRules ?? {}, nowMs, { ...opts, policy: input.assessmentPolicy, timezone: input.timezone })) {
    if (!inLine(due.gigKey)) continue;
    const subject = due.requestId ?? due.gigKey ?? due.title;
    const base = {
      gigKey: due.gigKey,
      role: due.title,
      ...(due.company ? { company: due.company } : {}),
      at: due.at,
    };
    const past = due.at !== null && Date.parse(due.at) < nowMs;
    const needsPrep = due.kind === "scheduled" || due.kind === "assessment";
    const round = needsPrep && due.gigKey ? roundForDue(due, openRounds.get(due.gigKey) ?? []) : undefined;
    if (round) listedRounds.add(round.id);
    const prep = needsPrep ? due.gigKey ? prepFor(due.gigKey, round) : { missing: true } : undefined;
    const url = roundActionLink(round?.link ?? null);
    if (due.reviewAction) {
      actions.push({
        ...base, role: undefined, key: subject, kind: "follow-up", title: due.title, url: due.url,
        weeklyReview: due.reviewAction, overdue: false, ackable: false,
      });
    } else if (due.kind === "networking-follow-up") {
      actions.push({
        ...base, key: due.requestId!, kind: "follow-up", title: "Networking follow-up",
        detail: due.platform, url: due.url, overdue: past, ackable: false,
      });
    } else if (due.kind === "scheduled") {
      actions.push({ ...base, key: `due|scheduled|${subject}|${due.at}`, kind: "interview", title: "Interview or call scheduled", prep, url, overdue: false, ackable: true });
    } else if (due.kind === "assessment") {
      actions.push({
        ...base,
        key: `due|assessment|${subject}|${due.at ?? ""}`,
        kind: "deadline",
        title: `${due.at ? "Assessment due" : "Assessment requested"}${due.verdict ? `: ${VERDICT_LABELS[due.verdict.verdict]}` : ""}`,
        prep, url,
        ...(due.briefing?.format || due.verdict ? { detail: [due.briefing?.format, ...(due.verdict?.reasons ?? [])].filter(Boolean).join(" · ") } : {}),
        ...(due.verdict && due.requestId ? { assessment: {
          requestId: due.requestId,
          verdict: due.verdict.verdict,
          reasons: due.verdict.reasons,
          draft: due.assessmentReply?.draft ?? null,
          canApprove: Boolean(input.schedulingApproval && due.assessmentReply?.canSend),
          deliveryUncertain: due.assessmentReply?.state === "check-send" || due.assessmentReply?.state === "sending",
        } } : {}),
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

  // Other Avenues entries (creator deals, teaching, events) have no gig, so they go to the first line.
  if (inLine(null)) {
    const today = localDay(now, input.timezone ?? "UTC");
    for (const row of listAvenues(opts)) {
      if (!row.followUp || row.followUp > today || closedStages.includes(row.stage)) continue;
      actions.push({
        key: `avenue|${row.id}|${row.followUp}`,
        kind: "follow-up",
        title: `${row.kind[0]!.toUpperCase()}${row.kind.slice(1)}: ${row.title}`,
        ...(row.notes ? { detail: row.notes.split("\n")[0] } : {}),
        gigKey: null,
        at: row.followUp,
        overdue: row.followUp < today,
        ackable: true,
      });
    }
  }

  // Rounds recorded in the workspace and calendar can exist without a mail/tracker deadline.
  for (const entry of pipeline) {
    for (const round of openRounds.get(entry.gigKey) ?? []) {
      if (!round.startsAt || Date.parse(round.startsAt) < nowMs || listedRounds.has(round.id)) continue;
      actions.push({
        key: `round|${round.id}|${round.startsAt}`,
        kind: round.type === "assessment" ? "deadline" : "interview",
        title: round.type === "assessment" ? "Assessment scheduled" : "Interview or call scheduled",
        gigKey: entry.gigKey,
        role: entry.title,
        company: entry.company ?? undefined,
        at: round.startsAt,
        overdue: false,
        url: roundActionLink(round.link),
        prep: prepFor(entry.gigKey, round),
        ackable: true,
      });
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
