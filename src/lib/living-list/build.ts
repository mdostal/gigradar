import type { DatabaseSync } from "node:sqlite";
import { formatInZone } from "../apply/zoned-time.js";
import { listIssues } from "../notify/issues.js";
import { listCalendarPlaceholders } from "../scheduling/calendar-placeholders.js";
import { getDb } from "../store/db.js";
import { ROUND_TYPE_LABELS, type RoundType } from "../store/round-types.js";
import { getLastLookAt, getLivingListRowStates } from "./state-store.js";
import {
  LIVING_LIST_SECTION_ORDER,
  type LivingListRow,
  type LivingListRowState,
  type LivingListSection,
  type LivingListSnapshot,
} from "./types.js";

const DEFAULT_ROUND_MS = 60 * 60_000;
const OUTCOME_WINDOW_MS = 14 * 24 * 60 * 60_000;

/** Priority used when two facts share the same mergeKey. Higher wins. */
const SECTION_MERGE_PRIORITY: Record<LivingListSection, number> = {
  outcomes: 5,
  booked_calls: 4,
  needs_you: 3,
  replies: 2,
  ignored: 1,
};

function readOr<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Collects open issues that need user attention. */
function collectIssueRows(db: DatabaseSync): LivingListRow[] {
  const open = readOr(() => listIssues({ open: true }, { db }), []);
  return open.map((issue) => ({
    id: `issue:${issue.id}`,
    mergeKey: issue.dedupeKey ? `issue:${issue.dedupeKey}` : `issue:${issue.source}:${issue.id}`,
    section: "needs_you",
    source: "issue",
    what: issue.title,
    whyNow: issue.message || `${issue.source} needs attention`,
    dueAt: issue.raisedAt,
    updatedAt: issue.raisedAt,
    expiresAt: null,
    primaryAction: {
      id: `open-issue-${issue.id}`,
      label: "Review issue",
      href: "/issues",
      actionType: "resolve",
    },
  }));
}

/** Collects upcoming interview rounds and calendar placeholders. */
function collectCallRows(db: DatabaseSync, now: string): LivingListRow[] {
  const rows: LivingListRow[] = [];
  const rounds = readOr(
    () =>
      db
        .prepare(`
          SELECT r.id, r.gig_key, r.type, r.starts_at, r.ends_at, r.time_zone, r.outcome, r.updated_at,
                 g.title, g.company, g.url
          FROM interview_rounds r
          JOIN applications a ON a.gig_key = r.gig_key
          JOIN gigs g ON g.key = r.gig_key
          WHERE r.starts_at IS NOT NULL AND a.stage NOT IN ('rejected', 'withdrawn')
        `)
        .all() as unknown as {
        id: string;
        gig_key: string;
        type: RoundType;
        starts_at: string;
        ends_at: string | null;
        time_zone: string;
        outcome: string | null;
        updated_at: string | null;
        title: string;
        company: string | null;
        url: string | null;
      }[],
    [],
  );

  for (const r of rounds) {
    const startMs = parseMs(r.starts_at);
    if (startMs === null) continue;
    const endIso = r.ends_at ?? new Date(startMs + DEFAULT_ROUND_MS).toISOString();
    const label = ROUND_TYPE_LABELS[r.type] ?? r.type;
    const companyOrTitle = r.company ?? r.title;

    if (r.outcome) {
      rows.push({
        id: `round-outcome:${r.id}`,
        mergeKey: `gig-round:${r.gig_key}:${r.id}`,
        section: "outcomes",
        source: "interview",
        what: `${companyOrTitle} — ${label}`,
        whyNow: `Outcome recorded: ${r.outcome}`,
        dueAt: null,
        updatedAt: r.updated_at ?? r.starts_at,
        expiresAt: new Date((parseMs(r.updated_at ?? r.starts_at) ?? startMs) + OUTCOME_WINDOW_MS).toISOString(),
        primaryAction: {
          id: `open-interview-${r.id}`,
          label: "View notes",
          href: `/gigs/${encodeURIComponent(r.gig_key)}/interview`,
          actionType: "open",
        },
        meta: { company: r.company, gigKey: r.gig_key, confirmed: true },
      });
    } else {
      rows.push({
        id: `round:${r.id}`,
        mergeKey: `gig-call:${r.gig_key}:${r.starts_at}`,
        section: "booked_calls",
        source: "interview",
        what: `${companyOrTitle} — ${label}`,
        whyNow: formatInZone(r.starts_at, r.time_zone),
        dueAt: r.starts_at,
        updatedAt: r.updated_at ?? r.starts_at,
        expiresAt: endIso,
        primaryAction: {
          id: `join-round-${r.id}`,
          label: "Open interview",
          href: `/gigs/${encodeURIComponent(r.gig_key)}/interview`,
          actionType: "join",
        },
        meta: { company: r.company, gigKey: r.gig_key, confirmed: true },
      });
    }
  }

  const placeholders = readOr(() => listCalendarPlaceholders({ db, activeOnly: true, now }), []);
  for (const p of placeholders) {
    const confirmed = p.status === "confirmed";
    rows.push({
      id: `placeholder:${p.id}`,
      mergeKey: p.gigKey ? `gig-call:${p.gigKey}:${p.startsAt}` : `placeholder:${p.id}`,
      section: confirmed ? "booked_calls" : "needs_you",
      source: "calendar",
      what: p.organization ? `${p.contactName} (${p.organization})` : p.contactName,
      whyNow: confirmed ? `${p.windowLabel} · confirmed hold` : `${p.windowLabel} · unconfirmed hold`,
      dueAt: p.startsAt,
      updatedAt: p.createdAt,
      expiresAt: p.endsAt ?? p.startsAt,
      primaryAction: {
        id: `confirm-hold-${p.id}`,
        label: confirmed ? "View hold" : "Confirm time",
        href: p.gigKey ? `/gigs/${encodeURIComponent(p.gigKey)}/interview` : "/inbox",
        actionType: confirmed ? "open" : "confirm",
      },
      meta: { company: p.organization ?? null, gigKey: p.gigKey ?? null, confirmed },
    });
  }

  return rows;
}

/** Collects recent inbox replies since lastLookAt (or recent 7 days if never looked). */
function collectReplyRows(db: DatabaseSync, lastLookAt: string | null, nowMs: number): LivingListRow[] {
  const cutoffIso = lastLookAt ?? new Date(nowMs - 7 * 24 * 60 * 60_000).toISOString();
  const messages = readOr(
    () =>
      db
        .prepare(`
          SELECT id, subject, sender_name, sender_email, snippet, received_at, gig_key, category
          FROM inbox_messages
          WHERE received_at > ?
          ORDER BY received_at DESC
          LIMIT 30
        `)
        .all(cutoffIso) as unknown as {
        id: string;
        subject: string | null;
        sender_name: string | null;
        sender_email: string | null;
        snippet: string | null;
        received_at: string;
        gig_key: string | null;
        category: string | null;
      }[],
    [],
  );

  return messages.map((m) => {
    const sender = m.sender_name || m.sender_email || "New reply";
    const isIgnored = m.category === "ignored" || m.category === "automated";
    return {
      id: `reply:${m.id}`,
      mergeKey: `reply:${m.id}`,
      section: isIgnored ? "ignored" : "replies",
      source: "mail",
      what: m.subject || `Reply from ${sender}`,
      whyNow: isIgnored ? `Ignored (${m.category})` : `From ${sender}${m.snippet ? ` — ${m.snippet.slice(0, 90)}` : ""}`,
      dueAt: null,
      updatedAt: m.received_at,
      expiresAt: null,
      ignoredReason: isIgnored ? `Classified as ${m.category}` : null,
      primaryAction: {
        id: `open-reply-${m.id}`,
        label: "Read reply",
        href: `/inbox-replies/${encodeURIComponent(m.id)}`,
        actionType: "reply",
      },
      meta: { gigKey: m.gig_key },
    };
  });
}

/** Collects recently recorded application outcomes (offer, rejected, withdrawn). */
function collectOutcomeRows(db: DatabaseSync, nowMs: number): LivingListRow[] {
  const cutoffIso = new Date(nowMs - OUTCOME_WINDOW_MS).toISOString();
  const apps = readOr(
    () =>
      db
        .prepare(`
          SELECT a.gig_key, a.stage, a.updated_at, a.notes, g.title, g.company
          FROM applications a
          JOIN gigs g ON g.key = a.gig_key
          WHERE a.stage IN ('offer', 'rejected', 'withdrawn') AND a.updated_at >= ?
          ORDER BY a.updated_at DESC
          LIMIT 25
        `)
        .all(cutoffIso) as unknown as {
        gig_key: string;
        stage: string;
        updated_at: string;
        notes: string | null;
        title: string;
        company: string | null;
      }[],
    [],
  );

  return apps.map((a) => ({
    id: `outcome:${a.gig_key}:${a.stage}`,
    mergeKey: `gig:${a.gig_key}`,
    section: "outcomes",
    source: "application",
    what: a.company ? `${a.company} — ${a.title}` : a.title,
    whyNow: a.notes ? `Recorded ${a.stage}: ${a.notes}` : `Recorded outcome: ${a.stage}`,
    dueAt: null,
    updatedAt: a.updated_at,
    expiresAt: new Date((parseMs(a.updated_at) ?? nowMs) + OUTCOME_WINDOW_MS).toISOString(),
    primaryAction: {
      id: `open-outcome-${a.gig_key}`,
      label: "View application",
      href: "/pipeline",
      actionType: "open",
    },
    meta: { company: a.company, gigKey: a.gig_key },
  }));
}

/**
 * Pure reconciliation & sorting engine for the living list.
 * - Merges/supersedes rows sharing the same `mergeKey` (higher section priority or newer fact wins).
 * - Drops expired rows (`expiresAt <= now`).
 * - Applies persisted snooze and done state (a newer fact after `doneAt` re-opens the row).
 * - Sorts each section deterministically.
 */
export function reconcileLivingListRows(
  rawRows: LivingListRow[],
  options: {
    now?: string;
    lastLookAt?: string | null;
    rowStates?: Map<string, LivingListRowState>;
  } = {},
): LivingListSnapshot {
  const now = options.now ?? new Date().toISOString();
  const nowMs = parseMs(now) ?? Date.now();
  const rowStates = options.rowStates ?? new Map<string, LivingListRowState>();

  // 1. Merge by mergeKey: higher priority section wins; tie breaks by newer updatedAt.
  const merged = new Map<string, LivingListRow>();
  for (const row of rawRows) {
    const existing = merged.get(row.mergeKey);
    if (!existing) {
      merged.set(row.mergeKey, row);
      continue;
    }
    const existingPrio = SECTION_MERGE_PRIORITY[existing.section];
    const incomingPrio = SECTION_MERGE_PRIORITY[row.section];
    const existingMs = parseMs(existing.updatedAt) ?? 0;
    const incomingMs = parseMs(row.updatedAt) ?? 0;
    if (incomingPrio > existingPrio || (incomingPrio === existingPrio && incomingMs >= existingMs)) {
      merged.set(row.mergeKey, row);
    }
  }

  // 2. Filter expired, snoozed, and done rows.
  const sections: Record<LivingListSection, LivingListRow[]> = {
    needs_you: [],
    booked_calls: [],
    replies: [],
    outcomes: [],
    ignored: [],
  };

  for (const row of merged.values()) {
    const expiresMs = parseMs(row.expiresAt);
    if (expiresMs !== null && expiresMs <= nowMs) {
      continue;
    }

    const state = rowStates.get(row.id);
    if (state) {
      const snoozedMs = parseMs(state.snoozedUntil);
      if (snoozedMs !== null && snoozedMs > nowMs) {
        continue;
      }
      const doneMs = parseMs(state.doneAt);
      const rowUpdatedMs = parseMs(row.updatedAt) ?? 0;
      if (doneMs !== null && doneMs >= rowUpdatedMs) {
        continue;
      }
    }

    sections[row.section].push(row);
  }

  // 3. Sort each section.
  const soonestFirst = (a: LivingListRow, b: LivingListRow): number => {
    const aDue = parseMs(a.dueAt);
    const bDue = parseMs(b.dueAt);
    if (aDue !== null && bDue !== null && aDue !== bDue) return aDue - bDue;
    if (aDue !== null && bDue === null) return -1;
    if (aDue === null && bDue !== null) return 1;
    return (parseMs(b.updatedAt) ?? 0) - (parseMs(a.updatedAt) ?? 0);
  };

  const newestFirst = (a: LivingListRow, b: LivingListRow): number =>
    (parseMs(b.updatedAt) ?? 0) - (parseMs(a.updatedAt) ?? 0);

  sections.needs_you.sort(soonestFirst);
  sections.booked_calls.sort(soonestFirst);
  sections.replies.sort(newestFirst);
  sections.outcomes.sort(newestFirst);
  sections.ignored.sort(newestFirst);

  const counts = {} as Record<LivingListSection, number>;
  for (const sec of LIVING_LIST_SECTION_ORDER) {
    counts[sec] = sections[sec].length;
  }

  return {
    generatedAt: now,
    lastLookAt: options.lastLookAt ?? null,
    sections,
    counts,
    totalActive: counts.needs_you + counts.booked_calls + counts.replies + counts.outcomes,
  };
}

export interface BuildLivingListOptions {
  db?: DatabaseSync;
  now?: string;
  /** Optional external rows (e.g. Cardea or plugin feeds) merged into the same model. */
  externalRows?: LivingListRow[];
}

export function buildLivingList({
  db = getDb(),
  now = new Date().toISOString(),
  externalRows = [],
}: BuildLivingListOptions = {}): LivingListSnapshot {
  const nowMs = parseMs(now) ?? Date.now();
  const lastLookAt = readOr(() => getLastLookAt({ db }), null);
  const rowStates = readOr(() => getLivingListRowStates({ db }), new Map());

  const rawRows: LivingListRow[] = [
    ...collectIssueRows(db),
    ...collectCallRows(db, now),
    ...collectReplyRows(db, lastLookAt, nowMs),
    ...collectOutcomeRows(db, nowMs),
    ...externalRows,
  ];

  return reconcileLivingListRows(rawRows, { now, lastLookAt, rowStates });
}
