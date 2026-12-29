// Types for the SQLite-backed Gig store. One place; everything in
// src/lib/store imports from here (mirrors the convention in ../types.ts).
import type { AutoFireRuleConfig, DraftContent, Gig, Tier } from "../types.js";
import type { PrepPacketContent } from "../apply/prep.js";

/**
 * Where a gig sits in your pipeline. Store-managed — sources/gate never set
 * this, only the user (via setStatus) or the store itself (new rows start
 * "new").
 */
export type GigStatus = "new" | "applied" | "interview" | "archived" | "ignored";

/**
 * WHY a gig ended up "archived" — a second dimension, orthogonal to
 * `GigStatus` itself (status-reconciliation-outcomes story, product-review-
 * followups epic). The owner's own words, 2026-09-01: "the ones we applied
 * to and got passed up by THEM (or they removed the contract)... versus...
 * any that we missed because they closed it or something (we didn't
 * apply)... so we can see if companies are all just withdrawing contracts
 * (we may be getting replaced by AI or cheaper rates) OR we are getting
 * passed up (our resume, positioning, experience, etc just isn't mapping
 * well)." `"ignored"` (the user's own "I don't like this one" choice) never
 * gets an outcomeReason — it's already self-explanatory and distinct from
 * anything COMPANY-driven, which is exactly what this field exists to
 * separate out.
 *
 * - `"rejected"` — we applied, the company explicitly said no (an
 *   application-status page's own "Passed"/"Rejected"/"Not Selected" label).
 * - `"withdrawn"` — we applied (or were mid-interview) and the listing
 *   later disappeared without an explicit rejection — the company likely
 *   pulled/filled/cancelled the role. Set either from a status label that
 *   means exactly this (Wellfound's "Expired") or automatically by
 *   recordScan() when an "applied"/"interview" gig goes unavailableSince.
 * - `"expired_unapplied"` — the listing disappeared before we ever applied
 *   at all — set automatically by recordScan() when a "new" gig goes
 *   unavailableSince. This is the "we missed it" bucket.
 */
export type OutcomeReason = import("../inbox/classify.js").ClosureReason | "rejected" | "withdrawn" | "expired_unapplied";

/**
 * A Gig as persisted by the store: every field from `Gig` (../types.ts) plus
 * the bookkeeping fields only the store knows about. Re-scans never reset
 * `status` or `firstSeen` — see recordScan().
 */
export interface StoredGig extends Gig {
  priorityLevel?: string | null;
  priorityReasons?: string[];
  priorityLevelSource?: "rule" | "manual";
  unleveledCause?: import("../matching/priority-level.js").UnleveledCause;
  /** `${sourceId}:${externalId}` — the store's primary key (see gigKey()). */
  key: string;
  status: GigStatus;
  /** See `OutcomeReason`'s own doc comment. Null while not (yet) known/applicable. */
  outcomeReason: OutcomeReason | null;
  outcomeSource?: "email" | Exclude<import("./application-stages.js").StageSource, "mail"> | null;
  /**
   * Freeform, human-readable context for `outcomeReason` — wherever
   * possible, the platform's OWN raw status-label text (e.g. "Passed",
   * "Expired"), never a fabricated summary. Null alongside a null
   * `outcomeReason`, and also null for an auto-computed `outcomeReason`
   * whose own doc comment already explains it fully (recordScan()'s two
   * delisting-driven cases set a real note too — see setOutcome() callers).
   */
  outcomeNote: string | null;
  /** ISO datetime of the first scan that ever saw this gig. Never moves once set. */
  firstSeen: string;
  /** ISO datetime of the most recent scan that saw this gig. */
  lastSeen: string;
  /**
   * ISO datetime this gig was first noticed missing from a source scan that
   * DID return other results — i.e. a real delisting signal, not a source
   * outage. Null while the gig is believed available. See recordScan().
   */
  unavailableSince: string | null;
  /**
   * ISO datetime this gig most recently reappeared in a scan after having
   * been unavailable. Kept as history — it is NOT cleared when the gig goes
   * unavailable again, only ever overwritten by a later reappearance.
   */
  reappearedAt: string | null;
}

/** One source's results for a single scan pass, as fed to recordScan(). */
export interface SourceScanBatch {
  sourceId: string;
  /**
   * Every gig this source returned this scan. MUST be an empty array (not
   * omitted) if the source ran fine but genuinely found nothing — that's
   * how recordScan tells "ran, found zero" apart from "didn't run at all".
   * Either way, a source with zero gigs never triggers delisting: only omit
   * a source from `batches` entirely when its fetch threw (see the runner's
   * `errors` list) — same rule, same non-effect on delisting.
   */
  gigs: Gig[];
  /**
   * deep-dive-audit-and-testing-framework epic: whether `gigs` represents
   * the COMPLETE, authoritative set of everything this source currently
   * has live — omitted/true for a real full-source scan (the normal case,
   * e.g. apply/runner.ts's own scan pass), `false` for a partial insert
   * (e.g. a status-reconciliation backfill inserting ONE gig it found on
   * an external application-status page). Gates delisting eligibility:
   * `recordScan()` only calls `flagUnavailableForSource()` when this is
   * NOT explicitly `false` — a single-gig backfill batch must never be
   * treated as "the complete truth about this source," which is exactly
   * what mass-archived real `applied` gigs as collateral damage before
   * this field existed (confirmed root cause, see that epic's design
   * discussion §1a).
   */
  isFullScan?: boolean;
}

/** Everything that happened in one recordScan() call — nothing silent. */
export interface ScanSummary {
  /** Every key upserted this scan, and whether it was a brand-new row. */
  upserted: { key: string; inserted: boolean }[];
  /** Keys that were unavailableSince before this scan and reappeared in it. */
  reappeared: string[];
  /**
   * Keys newly flagged unavailableSince this scan (real delisting signal
   * only). A key in here whose gig was `"new"` or `"applied"`/`"interview"`
   * ALSO just got auto-archived with an `OutcomeReason` stamped — see
   * flagUnavailableForSource()'s own doc comment in gigs.ts.
   */
  flaggedUnavailable: string[];
  /** Source ids that returned >=1 gig this scan (the delisting-eligible set). */
  sourcesWithResults: string[];
}

export interface GigFilter {
  status?: GigStatus;
  sourceId?: string;
  /** true = only currently-unavailable gigs, false = only currently-available, omit = both. */
  unavailable?: boolean;
  /** multi-group-architecture epic — only gigs whose matchedGroupIds contains this group id. */
  groupId?: string;
}

/**
 * Where a draft sits in the review/approve workflow (store/drafts.ts).
 * Separate from `GigStatus` on purpose — a gig can have a draft long
 * before, or without ever, being marked "applied"; see markDraftSubmitted()
 * for the one transition that keeps both statuses in sync.
 */
export type DraftStatus = "draft" | "approved" | "rejected" | "submitted" | "submitting";

/** An `application_drafts` row as persisted by the store (store/drafts.ts). */
export interface StoredDraft {
  /** `${sourceId}:${externalId}` — same value as the linked gig's own key (gigKey()). */
  gigKey: string;
  /** Parsed from the row's JSON-stringified `content` column. */
  content: DraftContent;
  status: DraftStatus;
  /** ISO datetime — set on every saveDraft() call, including a regeneration. */
  generatedAt: string;
  /** ISO datetime, null until status transitions to 'approved'. */
  approvedAt: string | null;
  /** ISO datetime, null until status transitions to 'submitted'. */
  submittedAt: string | null;
}

export interface DraftFilter {
  status?: DraftStatus;
}

/** An `interview_prep` row as persisted by the store (store/prep.ts). */
export interface StoredInterviewPrep {
  /** `${sourceId}:${externalId}` — same value as the linked gig's own key (gigKey()). */
  gigKey: string;
  /** Parsed from the row's JSON-stringified `content` column. */
  content: PrepPacketContent;
  /** ISO datetime — set on every saveInterviewPrep() call, including a regeneration. */
  generatedAt: string;
}

/** An `autofire_decisions` row as persisted by the store (store/drafts.ts's recordAutoFireDecision()). */
export interface StoredAutoFireDecision {
  allowed: boolean;
  dailyCap: number | null;
  gigKey: string;
  decidedAt: string;
  fired: boolean;
  reasons: string[];
  /** null when no per-pair rule was ever loaded for this decision (e.g. the kill switch stopped evaluation first). */
  ruleSnapshot: AutoFireRuleConfig | null;
}

/** A `chat_preferences` row as persisted by the store (store/chat.ts's recordChatPreference()) — chat-copilot-self-tuning epic. */
export interface StoredChatPreference {
  note: string;
  /** null when recorded with no session context (e.g. a batch/system note). */
  sessionId: string | null;
  createdAt: string;
}

/**
 * A `scan_cycles` row as persisted by the store (store/scan-cycles.ts's
 * recordScanCycle()) — status-strip-reflects-cycle-completion story. The
 * real per-cycle completion signal src/lib/status/status-strip.ts uses to
 * distinguish a fully-completed last cycle from a partial one; see
 * schema.ts's own header comment on this table for the full rationale.
 */
export interface StoredScanCycle {
  /** ISO datetime the cycle finished. */
  completedAt: string;
  /** Count of enabled sources this cycle was supposed to cover. */
  sourcesTotal: number;
  /** Source ids that errored or were skipped (backoff) this cycle — [] means a full, clean cycle. */
  incompleteSourceIds: string[];
}

/** pantheon-adapter story (PANT-1207). Lifecycle state of one adapter-triggered run — see schema.ts's `adapter_runs`. */
export type AdapterRunStatus = "running" | "succeeded" | "failed" | "interrupted";

/** One `adapter_runs` row (adapter-runs.ts). Counts are `null` until the run got far enough to know them. */
export interface StoredAdapterRun {
  id: string;
  status: AdapterRunStatus;
  startedAt: string;
  finishedAt: string | null;
  sourcesTotal: number | null;
  passedCount: number | null;
  rejectedCount: number | null;
  newCount: number | null;
  /** runRadar()'s own per-source errors — `{sourceId, message}` strings only, never a secret. */
  errors: { sourceId: string; message: string; needsVerification?: boolean }[];
  /** Run-level failure message when `status` is `failed`/`interrupted`. */
  error: string | null;
}

/** One `adapter_run_results` row: a MatchResult as runRadar() produced it, reasons verbatim. */
export interface StoredAdapterRunResult {
  runId: string;
  gigKey: string;
  pass: boolean;
  score: number;
  tier: Tier | null;
  reasons: string[];
  /** The gig as gated, without `Gig.raw`. */
  gig: Omit<Gig, "raw">;
}

/** One remembered form answer (applicant_answers, schema.ts). */
export interface StoredApplicantAnswer {
  /** Null for legacy answers whose author was never recorded. */
  savedBy: "owner" | "agent" | null;
  /** Short stable slug; saving the same topic again replaces the answer. */
  topic: string;
  /** How forms phrase the question, used for matching. */
  question: string;
  answer: string;
  category: string | null;
  /** Where the answer came from (the owner on a date, a file, a profile page). */
  source: string | null;
  updatedAt: string;
}

/** Lifecycle of one `apply_queue` row (apply-queue.ts). */
export const APPLY_QUEUE_STATES = ["queued", "running", "done", "parked", "deferred"] as const;
export type ApplyQueueState = (typeof APPLY_QUEUE_STATES)[number];

/**
 * Every terminal status an apply attempt can end in (`apply_attempts.status`;
 * an attempt still in flight is `running`).
 *
 * - `submitted`: sent, and a confirmation was observed.
 * - `filled`: the form is filled but was not sent (waiting on the owner or the submit policy).
 * - `needs-answer`: a required question has no confirmed answer.
 * - `needs-human`: something only a person can do (a captcha, a login, a signature).
 * - `duplicate`: the same company and role was already applied to through another channel.
 * - `closed`: the posting no longer accepts applications.
 * - `rate-limited`: the platform refused further applications for now.
 * - `blocked`: the platform blocked the session.
 * - `failed`: an error; retried up to the configured maximum.
 * - `skipped`: deliberately not attempted.
 * - `interrupted`: the process died before the attempt reported a result.
 */
export const APPLY_ATTEMPT_STATUSES = [
  "submitted",
  "filled",
  "needs-answer",
  "needs-human",
  "duplicate",
  "closed",
  "rate-limited",
  "blocked",
  "failed",
  "skipped",
  "interrupted",
] as const;
export type ApplyAttemptStatus = (typeof APPLY_ATTEMPT_STATUSES)[number];

/** What `apply_queue.last_status` can hold: an attempt's terminal status, or the queue-only `duplicate-pending`. */
export type ApplyQueueLastStatus = ApplyAttemptStatus | "duplicate-pending" | "company-cap-hold" | "company-slot-waitlisted" | "company-slot-holdback";

/** One `apply_queue` row: one gig on one platform waiting to be applied to. */
export interface StoredApplyQueueItem {
  id: number;
  gigKey: string;
  /** The channel the application goes through, e.g. "greenhouse" (see platformForUrl()). */
  platform: string;
  url: string;
  company: string | null;
  role: string;
  /** Top of the pay range in whatever unit the caller ranks by; null when unknown. */
  payTop: number | null;
  hasDraft: boolean;
  state: ApplyQueueState;
  /** How many times the item has been claimed. */
  attempts: number;
  /** ISO datetime the item may next be claimed at; null means now. */
  notBefore: string | null;
  /**
   * The status of the last attempt, null until one finished.
   * `duplicate-pending` is queue-only: the item is parked as a duplicate of
   * another item (`duplicateOf`) whose application is still in flight.
   */
  lastStatus: ApplyQueueLastStatus | null;
  lastNote: string | null;
  /** The lane holding the item while it is `running`. */
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  /** ISO datetime of the last claim; null if never claimed. */
  claimedAt: string | null;
  /**
   * The token of the item's last claim: strictly increasing across every
   * claim in the queue, so each claim has its own. A lane passes the value
   * from the item it was handed to startApplyAttempt() and
   * extendApplyLease(); a result or heartbeat carrying an older claim's
   * token is ignored. Null if never claimed.
   */
  claimSeq: number | null;
  /** The queue item this one is (or was held as) a duplicate of. */
  duplicateOf: number | null;
  /**
   * True from the moment a lane holding the item died (or was only slow):
   * it may have submitted. The flag is sticky. It outlives any later
   * result that did not settle the question (`failed`, `rate-limited`,
   * `needs-answer`, `blocked`, `needs-human`, `filled`, `closed`,
   * `skipped`) and a requeue, and is cleared only by `submitted`, by a
   * `duplicate` that finishes the item, by a result reported with
   * `verifiedNotSent: true`, or by requeueApplyItem(id, { verifiedNotSent:
   * true }). While it is set: verify no application exists before filling
   * the form again, the item counts against its platform's daily cap, and
   * other copies of the same role are held back as `duplicate-pending`.
   */
  needsCheck: boolean;
  createdAt: string;
  /** ISO datetime of the last state change. */
  updatedAt: string;
}

/** Which question an attempt answered and where the answer came from. Never the answer itself. */
export interface ApplyAnswerUsed {
  /** The question as the form labels it. */
  label: string;
  /** Where the answer came from, e.g. "profile", "answer-memory:work-authorization". */
  source: string;
}

/** One `apply_attempts` row: one try at one posting, written when it starts and updated once when it ends. */
export interface StoredApplyAttempt {
  id: number;
  queueId: number | null;
  gigKey: string;
  platform: string;
  driverId: string | null;
  lane: string | null;
  status: ApplyAttemptStatus | "running";
  startedAt: string;
  finishedAt: string | null;
  resumeUsed: string | null;
  answersUsed: ApplyAnswerUsed[] | null;
  /** The confirmation text or reference observed after sending. */
  confirmation: string | null;
  reasons: string[];
  /** The claim of the queue item this attempt was made under (StoredApplyQueueItem.claimSeq); null outside the queue. */
  claimSeq: number | null;
  /** True when the attempt used the submit control and saw no confirmation: an application may exist. */
  outcomeUnknown: boolean;
}

export type NeedsAnswerStatus = "open" | "answered" | "dismissed";

/**
 * `global`: one answer serves every posting that asks (work authorization).
 * `posting`: the answer is specific to the posting (why this company), so
 * the same wording from another posting is a separate item.
 */
export type NeedsAnswerScope = "global" | "posting";

/** One `needs_answer` row with the postings waiting on it. */
export interface StoredNeedsAnswer {
  id: number;
  /** The normalised question (see needsAnswerKey()); two postings asking the same thing share one item. */
  questionKey: string;
  scope: NeedsAnswerScope;
  /** The question verbatim, as first seen. */
  question: string;
  /** The form field kind, e.g. "text", "select", "checkbox". */
  kind: string;
  options: string[] | null;
  status: NeedsAnswerStatus;
  /** The answer-memory topic that resolved it. */
  answerTopic: string | null;
  createdAt: string;
  answeredAt: string | null;
  gigs: { gigKey: string; platform: string }[];
}

export type ConsentDecision = "given" | "declined";

/** One `consent_log` row: a consent given or declined on the applicant's behalf. */
export interface StoredConsent {
  id: number;
  gigKey: string;
  platform: string;
  /** The consent wording verbatim. */
  consentText: string;
  decision: ConsentDecision;
  /** What decided it, e.g. "answer-memory:privacy-notice" or "config-rule:follow-company". */
  source: string;
  createdAt: string;
}
