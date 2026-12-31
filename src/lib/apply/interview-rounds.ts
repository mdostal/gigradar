// Interview rounds (#298): what a round means for the application it
// belongs to. Saving a round moves the application's stage forward when the
// round shows it got further than the ledger knew; an invite creates or
// updates its round; the pipeline lists every active conversation with its
// next step. The table layer is src/lib/store/interview-rounds.ts.
//
// This module imports store files directly (not store/index.js) because
// the inbox recorder in the store calls into it. The debrief, which writes
// to answer memory, is in round-debrief.ts for the same reason.
import { agreedNextByGig, type AgreedNext } from "../cardea/agreed.js";
import { ownerTimeZone } from "../config/owner-zone.js";
import type { ParsedInvite } from "../inbox/interview-invite.js";
import { applicationNameFor } from "../notify/application.js";
import { recordNotificationEvent } from "../notify/events.js";
import { listApplicationLedger, setApplicationStage } from "../store/applications.js";
import { currentStage, type ApplicationStage, type StageChange, type StageSource } from "../store/application-stages.js";
import { getDb, withTransaction } from "../store/db.js";
import { getGig, type DbOption } from "../store/gigs.js";
import {
  findInterviewRoundByUid,
  getInterviewRound,
  insertInterviewRound,
  listInterviewRounds,
  updateInterviewRound,
  type RoundFields,
  type RoundOutcome,
  type RoundPerson,
  type RoundSource,
  type RoundType,
  type StoredInterviewRound,
} from "../store/interview-rounds.js";
import { ROUND_TYPE_LABELS } from "../store/round-types.js";
import { isValidTimeZone, toInstant } from "./zoned-time.js";

export { ROUND_TYPE_LABELS };

/** How far along an application is, for "did this round get it further". Ghosted counts as applied. */
const PROGRESS: Partial<Record<ApplicationStage, number>> = { applied: 0, ghosted: 0, viewed: 1, assessment: 2, screen: 3, interview: 4, offer: 5 };
const CLOSED: readonly ApplicationStage[] = ["rejected", "withdrawn", "expired"];

/** The stage a round of this type shows the application has reached. */
export function stageForRoundType(type: RoundType): "assessment" | "screen" | "interview" | "offer" {
  if (type === "assessment" || type === "offer") return type;
  return type === "hiring-manager" || type === "technical" || type === "panel" ? "interview" : "screen";
}

export interface RoundMeta {
  /** Where the round was learned. Defaults to the owner ("manual"). */
  source?: RoundSource;
  /** Where a stage change it causes is recorded as learned from. Defaults to "mail" for a mail round, else "manual". */
  stageSource?: StageSource;
  /** When it was learned (a mail's received time). Defaults to now. */
  at?: string;
}

/** Whether the round has happened: it advanced, was written up, or its time has passed. */
function roundTaken(round: StoredInterviewRound, now: string): boolean {
  return round.outcome === "advanced" || !!round.debriefedAt || (!!round.startsAt && round.startsAt <= now);
}

/**
 * Moves the application forward when a round that has happened shows it got
 * further than the ledger knew: a recruiter, AI/recorded or untyped round
 * means at least `screen`; a hiring-manager, technical or panel round means
 * `interview`. A round still to come moves nothing; it moves the stage once
 * it is taken (written up, an outcome recorded, or saved again after its
 * time). A round the company ended ("rejected") closes an open application.
 * Never moves an application backward, out of `offer`, or out of a closed
 * stage, and a cancelled or missed round says nothing.
 */
function followStage(round: StoredInterviewRound, meta: RoundMeta, opts: Required<DbOption> & { now: string }): StageChange | null {
  const stage = currentStage(opts.db, round.gigKey);
  if (stage === undefined || CLOSED.includes(stage) || round.outcome === "cancelled" || round.outcome === "no-show") return null;
  const change = { source: meta.stageSource ?? (round.source === "mail" ? "mail" as const : "manual" as const), evidence: round.evidence ?? `interview-round:${round.id}`, at: meta.at };
  if (round.outcome === "rejected") return setApplicationStage(round.gigKey, "rejected", change, { db: opts.db });
  if (!roundTaken(round, opts.now)) return null;
  const target = stageForRoundType(round.type);
  const progress = PROGRESS[stage];
  if (progress === undefined || progress >= PROGRESS[target]!) return null;
  return setApplicationStage(round.gigKey, target, change, { db: opts.db });
}

/** A round as a caller gives it. Times carry an offset ("...Z", "...-06:00") or are wall-clock time in `timeZone`. */
export interface RoundInput {
  type?: RoundType;
  startsAt?: string | null;
  endsAt?: string | null;
  timeZone?: string | null;
  people?: RoundPerson[];
  link?: string | null;
  outcome?: RoundOutcome | null;
  notes?: string | null;
  externalUid?: string | null;
  evidence?: string | null;
}

function withInstants(input: RoundInput, storedZone: string | null): RoundFields {
  const fields: RoundFields = { ...input };
  if (input.timeZone && !isValidTimeZone(input.timeZone)) {
    throw new Error(`Unknown time zone "${input.timeZone}" (use an IANA name such as "America/Chicago")`);
  }
  const zone = input.timeZone === undefined ? storedZone : input.timeZone;
  if (input.startsAt) {
    if (!zone) throw new Error("A round's time needs its time zone (an IANA name such as \"America/Chicago\")");
    fields.startsAt = toInstant(input.startsAt, zone);
    fields.timeZone = zone;
  }
  if (input.endsAt) {
    if (!zone) throw new Error("A round's time needs its time zone (an IANA name such as \"America/Chicago\")");
    fields.endsAt = toInstant(input.endsAt, zone);
  }
  return fields;
}

export interface SavedRound {
  round: StoredInterviewRound;
  created: boolean;
  /** The stage change the round caused, when it caused one. */
  stage: StageChange | null;
}

/** Adds a round to an application and moves the application's stage forward when the round shows it. */
export function addRound(gigKey: string, input: RoundInput & { type: RoundType }, meta: RoundMeta = {}, opts: DbOption & { now?: string } = {}): SavedRound {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const round = insertInterviewRound(gigKey, { ...withInstants(input, null), type: input.type, source: meta.source ?? "manual" }, { db, now });
    return { round, created: true, stage: followStage(round, meta, { db, now }) };
  });
}

/** Changes a round (`undefined` keeps a field, `null` clears it) and follows the stage the same way. */
export function updateRound(id: number, input: RoundInput, meta: RoundMeta = {}, opts: DbOption & { now?: string } = {}): SavedRound {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = getInterviewRound(id, { db });
    if (!current) throw new Error(`No interview round with id ${id}`);
    const round = updateInterviewRound(id, withInstants(input, current.timeZone), { db, now });
    return { round, created: false, stage: followStage(round, meta, { db, now }) };
  });
}

function mergePeople(stored: RoundPerson[], incoming: RoundPerson[]): RoundPerson[] {
  const merged = stored.map((p) => ({ ...p }));
  for (const p of incoming) {
    const match = merged.find((m) => (p.email && m.email ? m.email === p.email : !!p.name && m.name === p.name));
    if (match) Object.assign(match, { ...p, ...match });
    else merged.push({ ...p });
  }
  return merged;
}

export interface InviteMeta {
  source: "mail" | "calendar" | "manual";
  /** What backs it: `mail:<message id>`. Never the invite's text. */
  evidence?: string | null;
  /** When the invite was received. Defaults to now. */
  at?: string;
  stageSource?: StageSource;
  /** `mail-thread:<threadId>` of the mail the invite came in, so a round first learned from that thread's mail is the one updated. */
  threadUid?: string;
  /** False when the caller moves the stage itself (the mail sweep does, for an interview mail). Defaults to true. */
  followStage?: boolean;
}

const INVITE_FRESH_MS = 48 * 3_600_000;

/**
 * Records what the owner wants to hear about an interview (PANT-4782): only
 * a change that arrived by mail or through a booking, that is about the
 * future, and that is recent. What the owner enters themselves is not news.
 */
function noticeInvite(round: StoredInterviewRound, change: "new" | "moved" | "cancelled" | "back on", meta: InviteMeta, { db, now }: { db: NonNullable<DbOption["db"]>; now: string }): void {
  if (!meta.evidence?.startsWith("mail:") && !meta.evidence?.startsWith("scheduling:")) return;
  if (round.startsAt ? round.startsAt <= now : Date.parse(meta.at ?? now) < Date.parse(now) - INVITE_FRESH_MS) return;
  const name = applicationNameFor(round.gigKey, { db });
  const when = round.startsAt ? new Intl.DateTimeFormat("en-GB", {
    timeZone: ownerTimeZone(), weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(new Date(round.startsAt)) : null;
  const [title, body] = {
    new: [`Interview: ${name}`, when ? `It is on ${when}. Check that you are free and prepare.` : "They want to talk. No time is set yet."],
    moved: [`Interview moved: ${name}`, `The new time is ${when}. Check that you are free.`],
    cancelled: [`Interview cancelled: ${name}`, when ? `${when} is free again.` : "It will not take place."],
    "back on": [`Interview is on again: ${name}`, when ? `It is on ${when}. Check that you are free.` : "No time is set yet."],
  }[change] as [string, string];
  recordNotificationEvent({
    // One mail is told once, even when an old mail is read again.
    key: `interview:${round.id}:${meta.evidence.startsWith("mail:") ? meta.evidence : `${change}:${round.startsAt}`}`,
    kind: "interview", title, body, subject: name, page: `/gigs/${encodeURIComponent(round.gigKey)}/interview`, action: "Open the interview",
    ...(change !== "cancelled" && round.startsAt ? { expiresAt: round.startsAt } : {}),
  }, { db, now });
}

/**
 * Creates or updates the round an invite is about. The same invite (same
 * UID) updates its round: a moved time, new attendees, a new link, a
 * cancellation. An invite with no time leaves a stored time alone, and an
 * invite whose words state no round type leaves a stored type alone.
 * Returns undefined when there is nothing to record: a cancellation of a
 * round that was never on file, or a plain mail when the application
 * already has an open round that mail is most likely about.
 */
export function ingestInvite(gigKey: string, invite: ParsedInvite, meta: InviteMeta, opts: DbOption & { now?: string } = {}): SavedRound | undefined {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    let existing = invite.uid ? findInterviewRoundByUid(gigKey, invite.uid, { db }) : undefined;
    if (!existing && meta.threadUid && meta.threadUid !== invite.uid) {
      const fromThread = findInterviewRoundByUid(gigKey, meta.threadUid, { db });
      if (fromThread && !fromThread.startsAt && !fromThread.outcome && !fromThread.debriefedAt) existing = fromThread;
    }
    const follow = meta.followStage !== false;
    const roundMeta: RoundMeta = { source: meta.source, stageSource: meta.stageSource ?? (meta.source === "mail" ? "mail" : "manual"), at: meta.at };

    if (!existing) {
      if (invite.cancelled) return undefined;
      const plainMail = invite.uid?.startsWith("mail-thread:") === true;
      if (plainMail) {
        const open = listInterviewRounds({ gigKey }, { db }).some((r) => !r.outcome && !r.debriefedAt && (!r.startsAt || r.startsAt > (meta.at ?? now)));
        if (open) return undefined;
      }
      const round = insertInterviewRound(gigKey, {
        type: invite.type, source: meta.source, startsAt: invite.startsAt, endsAt: invite.endsAt, timeZone: invite.timeZone,
        people: invite.people, link: invite.link, externalUid: invite.uid, evidence: meta.evidence ?? null,
      }, { db, now });
      noticeInvite(round, "new", meta, { db, now });
      return { round, created: true, stage: follow ? followStage(round, roundMeta, { db, now }) : null };
    }

    const fields: RoundFields = { people: mergePeople(existing.people, invite.people) };
    if (invite.uid && existing.externalUid !== invite.uid) fields.externalUid = invite.uid;
    if (invite.type !== "other") fields.type = invite.type;
    if (invite.startsAt && invite.timeZone) {
      fields.startsAt = invite.startsAt;
      fields.endsAt = invite.endsAt;
      fields.timeZone = invite.timeZone;
    }
    if (invite.link) fields.link = invite.link;
    if (meta.evidence) fields.evidence = meta.evidence;
    if (invite.cancelled) {
      if (!existing.outcome) fields.outcome = "cancelled";
    } else if (existing.outcome === "cancelled") {
      fields.outcome = null; // the same event sent again: it is back on
    }
    const round = updateInterviewRound(existing.id, fields, { db, now });
    const change = fields.outcome === "cancelled" ? "cancelled" as const : fields.outcome === null ? "back on" as const
      : round.startsAt && round.startsAt !== existing.startsAt ? (existing.startsAt ? "moved" as const : "new" as const) : undefined;
    if (change) noticeInvite(change === "cancelled" ? existing : round, change, meta, { db, now });
    return { round, created: false, stage: follow ? followStage(round, roundMeta, { db, now }) : null };
  });
}

export type NextStepKind = "attend" | "debrief" | "schedule" | "respond-offer" | "await-reply" | "next-round";

export interface PipelineNextStep {
  kind: NextStepKind;
  /** One line saying what happens next. */
  label: string;
  /** The date the step is tied to: the round's start, or when the waiting began. */
  at: string | null;
  /** The zone `at` was scheduled in, for a round's start. */
  timeZone: string | null;
  roundId: number | null;
}

export interface PipelineEntry {
  gigKey: string;
  title: string;
  company: string | null;
  url: string;
  stage: ApplicationStage;
  stageUpdatedAt: string | null;
  rounds: StoredInterviewRound[];
  nextStep: PipelineNextStep;
  /** What was agreed on the last call, when Cardea reported one (PANT-4785). */
  agreedNext?: AgreedNext;
}

function withWhom(round: StoredInterviewRound): string {
  const names = round.people.map((p) => p.name ?? p.email).filter((n): n is string => !!n);
  return names.length ? ` with ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}` : "";
}

/** The next step of one application, from its stage and rounds. */
export function nextStepFor(stage: ApplicationStage, stageUpdatedAt: string | null, rounds: StoredInterviewRound[], now: string): PipelineNextStep {
  const open = rounds.filter((r) => !r.outcome);
  const label = (r: StoredInterviewRound) => `${ROUND_TYPE_LABELS[r.type]} round`;
  const upcoming = open.filter((r) => r.startsAt && r.startsAt >= now).sort((a, b) => a.startsAt!.localeCompare(b.startsAt!))[0];
  if (upcoming) return { kind: "attend", label: `Attend the ${label(upcoming)}${withWhom(upcoming)}`, at: upcoming.startsAt, timeZone: upcoming.timeZone, roundId: upcoming.id };
  const undebriefed = open.filter((r) => r.startsAt && r.startsAt < now && !r.debriefedAt).sort((a, b) => a.startsAt!.localeCompare(b.startsAt!))[0];
  if (undebriefed) return { kind: "debrief", label: `Record how the ${label(undebriefed)} went`, at: undebriefed.startsAt, timeZone: undebriefed.timeZone, roundId: undebriefed.id };
  const unscheduled = open.find((r) => !r.startsAt && !r.debriefedAt);
  if (unscheduled) return { kind: "schedule", label: `Set a time for the ${label(unscheduled)}${withWhom(unscheduled)}`, at: unscheduled.createdAt, timeZone: null, roundId: unscheduled.id };
  if (stage === "offer") return { kind: "respond-offer", label: "Respond to the offer", at: stageUpdatedAt, timeZone: null, roundId: null };
  const waiting = open.filter((r) => r.debriefedAt).sort((a, b) => b.debriefedAt!.localeCompare(a.debriefedAt!))[0];
  if (waiting) return { kind: "await-reply", label: `Waiting to hear back after the ${label(waiting)}`, at: waiting.startsAt ?? waiting.debriefedAt, timeZone: waiting.startsAt ? waiting.timeZone : null, roundId: waiting.id };
  return { kind: "next-round", label: "Waiting on the company for the next round; add it when it is set", at: stageUpdatedAt, timeZone: null, roundId: null };
}

const STEP_ORDER: Record<NextStepKind, number> = { "attend": 0, "debrief": 1, "schedule": 2, "respond-offer": 3, "await-reply": 4, "next-round": 4 };

/**
 * Every active conversation with its next step and date. Active means the
 * application is at screen, interview or offer, or is still open and has a
 * round with no outcome yet or a next step agreed on a call. Steps that need the applicant come first
 * (upcoming rounds soonest first), then the ones waiting on the company,
 * longest wait first.
 */
export function listPipeline(opts: DbOption & { now?: string } = {}): PipelineEntry[] {
  const db = opts.db ?? getDb();
  const now = opts.now ?? new Date().toISOString();
  const roundsByGig = new Map<string, StoredInterviewRound[]>();
  for (const round of listInterviewRounds({}, { db })) {
    const list = roundsByGig.get(round.gigKey) ?? [];
    list.push(round);
    roundsByGig.set(round.gigKey, list);
  }
  const agreed = agreedNextByGig({ db });
  const entries: PipelineEntry[] = [];
  for (const application of listApplicationLedger({ db })) {
    const rounds = roundsByGig.get(application.gigKey) ?? [];
    const conversing = application.stage === "assessment" || application.stage === "screen" || application.stage === "interview" || application.stage === "offer";
    if (!conversing && (CLOSED.includes(application.stage) || !(agreed.has(application.gigKey) || rounds.some((r) => !r.outcome)))) continue;
    const gig = getGig(application.gigKey, { db });
    if (!gig) continue;
    const agreedNext = agreed.get(application.gigKey);
    entries.push({
      gigKey: application.gigKey, title: gig.title, company: gig.company ?? null, url: gig.url,
      stage: application.stage, stageUpdatedAt: application.stageUpdatedAt, rounds,
      nextStep: nextStepFor(application.stage, application.stageUpdatedAt, rounds, now),
      ...(agreedNext ? { agreedNext } : {}),
    });
  }
  return entries.sort((a, b) =>
    STEP_ORDER[a.nextStep.kind] - STEP_ORDER[b.nextStep.kind]
    || (a.nextStep.at ?? "").localeCompare(b.nextStep.at ?? "")
    || a.gigKey.localeCompare(b.gigKey));
}
