// Live career interview sessions (PANT-2019): one row per interview topic
// (`interview_sessions`) and its conversation, turn by turn
// (`interview_turns`), with the graph changes each owner turn made.
//
// Like career-graph.ts, this module owns its tables and creates them on
// first use, and it is the only place that writes raw SQL against them. The
// conversation logic lives in src/lib/career-graph/live-interview.ts.
//
// PANT-2179 adds the adaptive interview's state to a session (its career
// depth, chapter plan and progress, how the owner answers, and whether
// extracted facts wait for confirmation) and `interview_proposals`: the
// facts an agent read out of an answer, staged as `proposed` until the
// owner confirms or rejects them.
//
// Everything here is the owner's personal data. It lives only in the
// owner's database.
import type { DatabaseSync } from "node:sqlite";

import {
  ensureCareerGraphSchema,
  type CareerDepthProfile,
  type CareerFacet,
  type CareerFacetValue,
  type CareerNodeKind,
  type FluencyTier,
  type InterviewChapter,
} from "./career-graph.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const INTERVIEW_STATUSES = ["active", "paused", "completed"] as const;
export type InterviewStatus = (typeof INTERVIEW_STATUSES)[number];

/** Who opened the session: the owner asked for the topic, or the agent proposed it from the gap map or a draft blocker. */
export type InterviewOrigin = "owner" | "agent";

/**
 * What a question digs for. `gap` is the first question on a facet. The
 * adaptive interview (PANT-2179) adds `freshness` (is a skill still
 * current), `transfer` (does experience carry over to another domain),
 * `ambiguity` (two sources disagree) and `chapter` (a chapter's open
 * question, asked before the graph holds anything for it).
 */
export const INTERVIEW_PROBES = ["gap", "confirm", "metric", "why", "comparison", "failure", "scale", "freshness", "transfer", "ambiguity", "chapter"] as const;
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

/** How the owner answers: typed text, voice transcripts, or both. */
export const INTERVIEW_MODALITIES = ["text", "voice", "mixed"] as const;
export type InterviewModality = (typeof INTERVIEW_MODALITIES)[number];

/**
 * What happens to facts the agent extracts from an answer: `staged` writes
 * them as `proposed` and waits for the owner to confirm each (the default
 * for new sessions); `immediate` saves them owner-confirmed at once (every
 * session before PANT-2179).
 */
export type InterviewConfirmation = "staged" | "immediate";

/** One chapter of an adaptive interview, with its progress. */
export interface InterviewChapterState extends InterviewChapter {
  /** Questions asked in this chapter so far, follow-ups included. */
  asked: number;
  status: "pending" | "done" | "skipped";
}

export interface InterviewSession {
  id: number;
  topic: string;
  focusNodeIds: number[];
  /** Adaptive interviews only: the career depth the chapters were planned for. Null for a single-topic interview. */
  depthProfile: CareerDepthProfile | null;
  chapters: InterviewChapterState[];
  /** Index into `chapters` of the chapter being asked. */
  chapterIndex: number;
  modality: InterviewModality;
  confirmation: InterviewConfirmation;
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
  /** The chapter key the turn belongs to (adaptive interviews). */
  chapter: string | null;
  /** For an owner turn: typed or spoken. */
  modality: "text" | "voice" | null;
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
  // PANT-2179: facts extracted from an owner turn, waiting for the owner.
  `CREATE TABLE IF NOT EXISTS interview_proposals (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     session_id  INTEGER NOT NULL REFERENCES interview_sessions(id) ON DELETE CASCADE,
     turn_id     INTEGER NOT NULL REFERENCES interview_turns(id) ON DELETE CASCADE,
     label       TEXT NOT NULL,
     payload     TEXT NOT NULL DEFAULT '{}', -- JSON InterviewProposalPayload
     status      TEXT NOT NULL CHECK (status IN ('proposed','confirmed','rejected')),
     created_at  TEXT NOT NULL,
     decided_at  TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS idx_interview_proposals_session ON interview_proposals(session_id, status)`,
];

/** Columns added after the tables shipped (PANT-2179), so an existing store gets them on first use. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  ["interview_sessions", "depth_profile", "TEXT"],
  ["interview_sessions", "chapters", "TEXT NOT NULL DEFAULT '[]'"],
  ["interview_sessions", "chapter_index", "INTEGER NOT NULL DEFAULT 0"],
  ["interview_sessions", "modality", "TEXT NOT NULL DEFAULT 'text'"],
  // Sessions from before staging saved extracted facts at once; they keep doing so.
  ["interview_sessions", "confirmation", "TEXT NOT NULL DEFAULT 'immediate'"],
  ["interview_turns", "chapter", "TEXT"],
  ["interview_turns", "modality", "TEXT"],
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the interview tables (and the career graph's) on this connection if they are not there yet. Idempotent. */
export function ensureCareerInterviewSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  ensureCareerGraphSchema(db);
  withTransaction(db, () => {
    for (const statement of CAREER_INTERVIEW_SCHEMA_STATEMENTS) db.prepare(statement).run();
    for (const [table, column, type] of ADDED_COLUMNS) {
      const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((item) => item.name);
      if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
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
  depth_profile: CareerDepthProfile | null;
  chapters: string;
  chapter_index: number;
  modality: InterviewModality;
  confirmation: InterviewConfirmation;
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
  chapter: string | null;
  modality: "text" | "voice" | null;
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
  depthProfile: row.depth_profile,
  chapters: parseJson<InterviewChapterState[]>(row.chapters, []),
  chapterIndex: row.chapter_index,
  modality: row.modality,
  confirmation: row.confirmation,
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
  chapter: row.chapter,
  modality: row.modality,
  mutations: parseJson<InterviewMutation[]>(row.mutations, []),
  retractedAt: row.retracted_at,
  createdAt: row.created_at,
});

/** Opens a session as `active`, pausing whichever one was active. */
export function createInterviewSession(
  input: {
    topic: string;
    focusNodeIds: number[];
    origin: InterviewOrigin;
    reason?: string | null;
    depthProfile?: CareerDepthProfile | null;
    chapters?: InterviewChapter[];
    modality?: InterviewModality;
    /** Defaults to `staged`. */
    confirmation?: InterviewConfirmation;
  },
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
        `INSERT INTO interview_sessions (topic, focus_node_ids, status, origin, reason, depth_profile, chapters, chapter_index, modality, confirmation,
           created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, ?, ?, 0, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        topic,
        JSON.stringify([...new Set(input.focusNodeIds)]),
        input.origin,
        input.reason?.trim() || null,
        input.depthProfile ?? null,
        JSON.stringify((input.chapters ?? []).map((chapter) => ({ ...chapter, asked: 0, status: "pending" }))),
        input.modality ?? "text",
        input.confirmation ?? "staged",
        now,
        now,
      ) as SessionRow;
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
    chapter?: string | null;
    modality?: "text" | "voice" | null;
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
        `INSERT INTO interview_turns (session_id, seq, role, text, node_id, facet, probe, chapter, modality, mutations, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        input.sessionId,
        seq,
        input.role,
        input.text,
        input.nodeId ?? null,
        input.facet ?? null,
        input.probe ?? null,
        input.chapter ?? null,
        input.modality ?? null,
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

/** Saves an adaptive session's chapter progress, the chapter it is on and how the owner has been answering. */
export function setInterviewProgress(
  id: number,
  input: { chapters?: InterviewChapterState[]; chapterIndex?: number; modality?: InterviewModality },
  opts: WriteOpts = {},
): InterviewSession {
  const db = open(opts);
  const current = getInterviewSession(id, { db });
  if (!current) throw new Error(`No interview session with id ${id}`);
  const row = db
    .prepare("UPDATE interview_sessions SET chapters = ?, chapter_index = ?, modality = ?, updated_at = ? WHERE id = ? RETURNING *")
    .get(
      JSON.stringify(input.chapters ?? current.chapters),
      input.chapterIndex ?? current.chapterIndex,
      input.modality ?? current.modality,
      opts.now ?? new Date().toISOString(),
      id,
    ) as SessionRow;
  return toSession(row);
}

// ---------------------------------------------------------------- proposals

export const INTERVIEW_PROPOSAL_STATUSES = ["proposed", "confirmed", "rejected"] as const;
export type InterviewProposalStatus = (typeof INTERVIEW_PROPOSAL_STATUSES)[number];

/**
 * What one proposal holds. `mutations` are the rows its staging wrote (nodes
 * and edges as `proposed`, versions, and evidence under `source`); `summary`
 * and `update` are changes held back until the owner confirms.
 */
export interface InterviewProposalPayload {
  /** The evidence source every row of this proposal carries: `interview:<session>:turn:<turn>:p<id>`. */
  source: string;
  mutations: InterviewMutation[];
  /** A corrected summary, applied on confirmation; `previous` is what it replaced, so a later retraction can put it back. */
  summary?: { nodeId: number; text: string; previous?: string | null };
  /** A node the agent added to hold the answer (`attachTo`); rejecting the proposal removes it. */
  attach?: number;
  update?: { nodeId: number; kind: CareerNodeKind; name: string; lastPracticedAt?: string; fluencyTier?: FluencyTier };
}

export interface InterviewProposal {
  id: number;
  sessionId: number;
  turnId: number;
  label: string;
  payload: InterviewProposalPayload;
  status: InterviewProposalStatus;
  createdAt: string;
  decidedAt: string | null;
}

type ProposalRow = {
  id: number;
  session_id: number;
  turn_id: number;
  label: string;
  payload: string;
  status: InterviewProposalStatus;
  created_at: string;
  decided_at: string | null;
};

const toProposal = (row: ProposalRow): InterviewProposal => ({
  id: row.id,
  sessionId: row.session_id,
  turnId: row.turn_id,
  label: row.label,
  payload: parseJson<InterviewProposalPayload>(row.payload, { source: "", mutations: [] }),
  status: row.status,
  createdAt: row.created_at,
  decidedAt: row.decided_at,
});

/** Adds a proposal with an empty payload; its id names its evidence source, so the payload is filled in after (setInterviewProposalPayload). */
export function addInterviewProposal(input: { sessionId: number; turnId: number; label: string }, opts: WriteOpts = {}): InterviewProposal {
  const row = open(opts)
    .prepare("INSERT INTO interview_proposals (session_id, turn_id, label, status, created_at) VALUES (?, ?, ?, 'proposed', ?) RETURNING *")
    .get(input.sessionId, input.turnId, input.label, opts.now ?? new Date().toISOString()) as ProposalRow;
  return toProposal(row);
}

export function setInterviewProposalPayload(id: number, payload: InterviewProposalPayload, opts: DbOption = {}): void {
  open(opts).prepare("UPDATE interview_proposals SET payload = ? WHERE id = ?").run(JSON.stringify(payload), id);
}

export function setInterviewProposalStatus(id: number, status: InterviewProposalStatus, opts: WriteOpts = {}): InterviewProposal {
  const row = open(opts)
    .prepare("UPDATE interview_proposals SET status = ?, decided_at = ? WHERE id = ? RETURNING *")
    .get(status, status === "proposed" ? null : opts.now ?? new Date().toISOString(), id) as ProposalRow | undefined;
  if (!row) throw new Error(`No interview proposal with id ${id}`);
  return toProposal(row);
}

export function getInterviewProposal(id: number, opts: DbOption = {}): InterviewProposal | null {
  const row = open(opts).prepare("SELECT * FROM interview_proposals WHERE id = ?").get(id) as ProposalRow | undefined;
  return row ? toProposal(row) : null;
}

/** A session's proposals in the order they were made, optionally of one status or one turn. */
export function listInterviewProposals(
  sessionId: number,
  filter: { status?: InterviewProposalStatus; turnId?: number } = {},
  opts: DbOption = {},
): InterviewProposal[] {
  const clauses = ["session_id = ?"];
  const params: Array<string | number> = [sessionId];
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.turnId !== undefined) {
    clauses.push("turn_id = ?");
    params.push(filter.turnId);
  }
  return (open(opts).prepare(`SELECT * FROM interview_proposals WHERE ${clauses.join(" AND ")} ORDER BY id`).all(...params) as unknown as ProposalRow[]).map(toProposal);
}
