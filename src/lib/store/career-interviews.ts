// Live career interview sessions (PANT-2019): one row per interview topic
// (`interview_sessions`) and its conversation, turn by turn
// (`interview_turns`), with the graph changes each owner turn made.
//
// Like career-graph.ts, this module owns its tables and creates them on
// first use, and it is the only place that writes raw SQL against them. The
// conversation logic lives in src/lib/career-graph/live-interview.ts.
//
// Everything here is the owner's personal data. It lives only in the
// owner's database.
import type { DatabaseSync } from "node:sqlite";

import { ensureCareerGraphSchema, type CareerFacet, type CareerFacetValue } from "./career-graph.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const INTERVIEW_STATUSES = ["active", "paused", "completed"] as const;
export type InterviewStatus = (typeof INTERVIEW_STATUSES)[number];

/** Who opened the session: the owner asked for the topic, or the agent proposed it from the gap map or a draft blocker. */
export type InterviewOrigin = "owner" | "agent";

/** What a follow-up question digs for. `gap` is the first question on a facet. */
export const INTERVIEW_PROBES = ["gap", "confirm", "metric", "why", "comparison", "failure", "scale"] as const;
export type InterviewProbe = (typeof INTERVIEW_PROBES)[number];

/**
 * One change an owner turn made to the career graph. `created` says whether
 * the row is new (a retraction removes it) or already existed (a retraction
 * leaves it). A facet change keeps the value it replaced.
 */
export type InterviewMutation =
  | { type: "facet"; nodeId: number; facet: CareerFacet; status: "answered" | "skipped"; previous: CareerFacetValue | null; label: string }
  | { type: "node"; id: number; created: boolean; label: string; /** Set when the turn replaced the node's summary: what to put back on retraction. */ previousSummary?: string | null }
  | { type: "edge"; id: number; created: boolean; label: string }
  | { type: "version"; id: number; created: boolean; label: string }
  | { type: "evidence"; target: string; label: string };

export interface InterviewSession {
  id: number;
  topic: string;
  focusNodeIds: number[];
  status: InterviewStatus;
  origin: InterviewOrigin;
  /** Why this topic: the gap or the draft blocker that prompted it. */
  reason: string | null;
  /** The owner's closing note, set on completion. */
  note: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface InterviewTurn {
  id: number;
  sessionId: number;
  seq: number;
  role: "interviewer" | "owner";
  text: string;
  /** For an interviewer turn: the node and facet the question is about, and what it probes. */
  nodeId: number | null;
  facet: CareerFacet | null;
  probe: InterviewProbe | null;
  /** For an owner turn: what it changed in the graph. */
  mutations: InterviewMutation[];
  /** Set when the owner took the turn back; its graph changes were undone. */
  retractedAt: string | null;
  createdAt: string;
}

export const CAREER_INTERVIEW_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS interview_sessions (
     id             INTEGER PRIMARY KEY AUTOINCREMENT,
     topic          TEXT NOT NULL,
     focus_node_ids TEXT NOT NULL DEFAULT '[]', -- JSON array of career_nodes ids
     status         TEXT NOT NULL CHECK (status IN ('active','paused','completed')),
     origin         TEXT NOT NULL CHECK (origin IN ('owner','agent')),
     reason         TEXT,
     note           TEXT,
     created_at     TEXT NOT NULL,
     updated_at     TEXT NOT NULL,
     completed_at   TEXT
   )`,
  // At most one interview is live at a time; starting or resuming another pauses it.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_interview_sessions_one_active ON interview_sessions(status) WHERE status = 'active'`,
  `CREATE TABLE IF NOT EXISTS interview_turns (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id   INTEGER NOT NULL REFERENCES interview_sessions(id) ON DELETE CASCADE,
     seq          INTEGER NOT NULL,
     role         TEXT NOT NULL CHECK (role IN ('interviewer','owner')),
     text         TEXT NOT NULL,
     node_id      INTEGER,
     facet        TEXT,
     probe        TEXT,
     mutations    TEXT NOT NULL DEFAULT '[]', -- JSON InterviewMutation[]
     retracted_at TEXT,
     created_at   TEXT NOT NULL,
     UNIQUE (session_id, seq)
   )`,
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the interview tables (and the career graph's) on this connection if they are not there yet. Idempotent. */
export function ensureCareerInterviewSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  ensureCareerGraphSchema(db);
  withTransaction(db, () => {
    for (const statement of CAREER_INTERVIEW_SCHEMA_STATEMENTS) db.prepare(statement).run();
  });
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureCareerInterviewSchema(db);
  return db;
}

type WriteOpts = DbOption & { now?: string };

type SessionRow = {
  id: number;
  topic: string;
  focus_node_ids: string;
  status: InterviewStatus;
  origin: InterviewOrigin;
  reason: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};
type TurnRow = {
  id: number;
  session_id: number;
  seq: number;
  role: "interviewer" | "owner";
  text: string;
  node_id: number | null;
  facet: CareerFacet | null;
  probe: InterviewProbe | null;
  mutations: string;
  retracted_at: string | null;
  created_at: string;
};

function parseJson<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

const toSession = (row: SessionRow): InterviewSession => ({
  id: row.id,
  topic: row.topic,
  focusNodeIds: parseJson<number[]>(row.focus_node_ids, []),
  status: row.status,
  origin: row.origin,
  reason: row.reason,
  note: row.note,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
});
const toTurn = (row: TurnRow): InterviewTurn => ({
  id: row.id,
  sessionId: row.session_id,
  seq: row.seq,
  role: row.role,
  text: row.text,
  nodeId: row.node_id,
  facet: row.facet,
  probe: row.probe,
  mutations: parseJson<InterviewMutation[]>(row.mutations, []),
  retractedAt: row.retracted_at,
  createdAt: row.created_at,
});

/** Opens a session as `active`, pausing whichever one was active. */
export function createInterviewSession(
  input: { topic: string; focusNodeIds: number[]; origin: InterviewOrigin; reason?: string | null },
  opts: WriteOpts = {},
): InterviewSession {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const topic = input.topic.trim();
  if (!topic) throw new Error("An interview needs a topic");
  return withTransaction(db, () => {
    db.prepare("UPDATE interview_sessions SET status = 'paused', updated_at = ? WHERE status = 'active'").run(now);
    const row = db
      .prepare(
        `INSERT INTO interview_sessions (topic, focus_node_ids, status, origin, reason, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?) RETURNING *`,
      )
      .get(topic, JSON.stringify([...new Set(input.focusNodeIds)]), input.origin, input.reason?.trim() || null, now, now) as SessionRow;
    return toSession(row);
  });
}

export function getInterviewSession(id: number, opts: DbOption = {}): InterviewSession | null {
  const row = open(opts).prepare("SELECT * FROM interview_sessions WHERE id = ?").get(id) as SessionRow | undefined;
  return row ? toSession(row) : null;
}

export function getActiveInterviewSession(opts: DbOption = {}): InterviewSession | null {
  const row = open(opts).prepare("SELECT * FROM interview_sessions WHERE status = 'active'").get() as SessionRow | undefined;
  return row ? toSession(row) : null;
}

/** Sessions, most recently touched first, optionally of one status. */
export function listInterviewSessions(filter: { status?: InterviewStatus } = {}, opts: DbOption = {}): InterviewSession[] {
  const db = open(opts);
  const rows = (filter.status
    ? db.prepare("SELECT * FROM interview_sessions WHERE status = ? ORDER BY updated_at DESC, id DESC").all(filter.status)
    : db.prepare("SELECT * FROM interview_sessions ORDER BY updated_at DESC, id DESC").all()) as unknown as SessionRow[];
  return rows.map(toSession);
}

/**
 * Moves a session to `status`. Making one `active` pauses whichever other
 * one was; `completed` stamps the completion time and keeps the note. A
 * completed session stays completed.
 */
export function setInterviewSessionStatus(id: number, status: InterviewStatus, opts: WriteOpts & { note?: string | null } = {}): InterviewSession {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    const current = getInterviewSession(id, { db });
    if (!current) throw new Error(`No interview session with id ${id}`);
    if (current.status === "completed" && status !== "completed") throw new Error(`Interview ${id} is completed; start a new one on the topic instead`);
    if (status === "active") db.prepare("UPDATE interview_sessions SET status = 'paused', updated_at = ? WHERE status = 'active' AND id <> ?").run(now, id);
    const row = db
      .prepare(
        `UPDATE interview_sessions SET status = ?, updated_at = ?,
           completed_at = CASE WHEN ? = 'completed' THEN COALESCE(completed_at, ?) ELSE completed_at END,
           note = COALESCE(?, note)
         WHERE id = ? RETURNING *`,
      )
      .get(status, now, status, now, opts.note?.trim() || null, id) as SessionRow;
    return toSession(row);
  });
}

/** Adds node ids to a session's focus (a topic can widen as the owner talks). */
export function addInterviewFocus(id: number, nodeIds: number[], opts: WriteOpts = {}): InterviewSession {
  const db = open(opts);
  const current = getInterviewSession(id, { db });
  if (!current) throw new Error(`No interview session with id ${id}`);
  const focus = [...new Set([...current.focusNodeIds, ...nodeIds])];
  const row = db
    .prepare("UPDATE interview_sessions SET focus_node_ids = ?, updated_at = ? WHERE id = ? RETURNING *")
    .get(JSON.stringify(focus), opts.now ?? new Date().toISOString(), id) as SessionRow;
  return toSession(row);
}

/** Appends one turn to a session's conversation and touches the session. */
export function addInterviewTurn(
  input: {
    sessionId: number;
    role: "interviewer" | "owner";
    text: string;
    nodeId?: number | null;
    facet?: CareerFacet | null;
    probe?: InterviewProbe | null;
    mutations?: InterviewMutation[];
  },
  opts: WriteOpts = {},
): InterviewTurn {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  return withTransaction(db, () => {
    if (!getInterviewSession(input.sessionId, { db })) throw new Error(`No interview session with id ${input.sessionId}`);
    const { seq } = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM interview_turns WHERE session_id = ?").get(input.sessionId) as { seq: number };
    const row = db
      .prepare(
        `INSERT INTO interview_turns (session_id, seq, role, text, node_id, facet, probe, mutations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        input.sessionId,
        seq,
        input.role,
        input.text,
        input.nodeId ?? null,
        input.facet ?? null,
        input.probe ?? null,
        JSON.stringify(input.mutations ?? []),
        now,
      ) as TurnRow;
    db.prepare("UPDATE interview_sessions SET updated_at = ? WHERE id = ?").run(now, input.sessionId);
    return toTurn(row);
  });
}

/** Replaces the graph changes recorded on a turn (they are known only after the turn row exists, since evidence names the turn). */
export function setInterviewTurnMutations(turnId: number, mutations: InterviewMutation[], opts: DbOption = {}): void {
  open(opts).prepare("UPDATE interview_turns SET mutations = ? WHERE id = ?").run(JSON.stringify(mutations), turnId);
}

export function markInterviewTurnRetracted(turnId: number, opts: WriteOpts = {}): void {
  open(opts).prepare("UPDATE interview_turns SET retracted_at = ? WHERE id = ?").run(opts.now ?? new Date().toISOString(), turnId);
}

export function getInterviewTurn(id: number, opts: DbOption = {}): InterviewTurn | null {
  const row = open(opts).prepare("SELECT * FROM interview_turns WHERE id = ?").get(id) as TurnRow | undefined;
  return row ? toTurn(row) : null;
}

/** A session's conversation in order. */
export function listInterviewTurns(sessionId: number, opts: DbOption = {}): InterviewTurn[] {
  return (open(opts).prepare("SELECT * FROM interview_turns WHERE session_id = ? ORDER BY seq").all(sessionId) as unknown as TurnRow[]).map(toTurn);
}
