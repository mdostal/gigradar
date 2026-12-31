export type LivingListSection =
  | "needs_you"
  | "booked_calls"
  | "replies"
  | "outcomes"
  | "ignored";

export const LIVING_LIST_SECTION_ORDER: readonly LivingListSection[] = [
  "needs_you",
  "booked_calls",
  "replies",
  "outcomes",
  "ignored",
] as const;

export type LivingListSource =
  | "mail"
  | "calendar"
  | "interview"
  | "application"
  | "issue"
  | "cardea";

export interface LivingListAction {
  id: string;
  label: string;
  href?: string;
  external?: boolean;
  actionType: "open" | "join" | "resolve" | "reply" | "review" | "confirm";
}

export interface LivingListRow {
  /** Stable row identity used for snooze/done state and FLIP motion. */
  id: string;
  /** Canonical key used to merge/supersede related facts across feeds. */
  mergeKey: string;
  section: LivingListSection;
  source: LivingListSource;
  /** Concise description of what the item is. */
  what: string;
  /** Why it is in this section right now (due time, context, or ignore reason). */
  whyNow: string;
  /** ISO timestamp for urgency/chronological sorting (soonest first). */
  dueAt: string | null;
  /** ISO timestamp of the latest fact that touched this row. */
  updatedAt: string;
  /** ISO timestamp after which the row leaves the list automatically. */
  expiresAt: string | null;
  /** One primary visible action for the row. */
  primaryAction: LivingListAction;
  /** Present when the row is in the `ignored` section. */
  ignoredReason?: string | null;
  /** Optional metadata for chips and deep links. */
  meta?: {
    company?: string | null;
    gigKey?: string | null;
    confirmed?: boolean;
  };
}

export interface LivingListRowState {
  id: string;
  snoozedUntil: string | null;
  doneAt: string | null;
  updatedAt: string;
}

export interface LivingListSnapshot {
  generatedAt: string;
  lastLookAt: string | null;
  sections: Record<LivingListSection, LivingListRow[]>;
  counts: Record<LivingListSection, number>;
  totalActive: number;
}
