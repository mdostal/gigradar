// Tailored resumes (PANT-2013): every resume gigradar generated for a gig,
// stored as the exact artifact (Markdown and PDF bytes) with the graph
// nodes and edges each line cites and the grounding review it passed or
// failed. Rows are never edited: a regenerated resume is a new row, so an
// application's `tailored_resume_id` always names what was actually sent.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DraftGrounding } from "../content/review.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const TAILORED_RESUME_SCHEMA = `CREATE TABLE IF NOT EXISTS tailored_resumes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  gig_key       TEXT NOT NULL,
  template      TEXT NOT NULL,
  -- 'ready' passed the grounding gate; 'blocked' did not; 'sparse' passed it but holds too
  -- little work to beat a stored resume (PANT-2816). Only 'ready' is ever attached to an application.
  status        TEXT NOT NULL CHECK (status IN ('ready', 'blocked', 'sparse')),
  markdown      TEXT NOT NULL,
  pdf           BLOB NOT NULL,
  pdf_sha256    TEXT NOT NULL,
  -- JSON: [{ line, text, ids, quotes }] per resume line, ids like 'graph:12', 'graph-cross:4', 'profile:email'.
  citations     TEXT NOT NULL,
  -- JSON: the DraftGrounding from reviewGrounding(), plus problems.
  grounding     TEXT NOT NULL,
  -- JSON: the listing's requirements by status (careerGraphSummary()).
  requirements  TEXT NOT NULL,
  created_at    TEXT NOT NULL
) STRICT`;

const ready = new WeakSet<DatabaseSync>();

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  if (!ready.has(db)) {
    db.exec(TAILORED_RESUME_SCHEMA);
    allowSparseStatus(db);
    db.exec("CREATE INDEX IF NOT EXISTS idx_tailored_resumes_gig ON tailored_resumes(gig_key, id)");
    ready.add(db);
  }
  return db;
}

/**
 * A table created before PANT-2816 only allows 'ready' and 'blocked'. SQLite
 * cannot alter a CHECK constraint, so the table is rebuilt once with the
 * current schema and every row copied over, ids kept.
 */
function allowSparseStatus(db: DatabaseSync): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tailored_resumes'").get() as { sql: string } | undefined;
  if (!row || /status IN \([^)]*'sparse'/.test(row.sql)) return;
  withTransaction(db, () => {
    db.exec("ALTER TABLE tailored_resumes RENAME TO tailored_resumes_pre_sparse");
    db.exec(TAILORED_RESUME_SCHEMA);
    db.exec(`INSERT INTO tailored_resumes (${COLUMNS_WITH_PDF}) SELECT ${COLUMNS_WITH_PDF} FROM tailored_resumes_pre_sparse`);
    db.exec("DROP TABLE tailored_resumes_pre_sparse");
  });
}

export type TailoredResumeStatus = "ready" | "blocked" | "sparse";

export interface TailoredResumeCitation {
  /** The answer key the line was reviewed under (`line:<n>`). */
  line: string;
  text: string;
  ids: string[];
  /** Each quote occurs verbatim in the source it names (checked again by verifyTailoredResume()). */
  quotes: Array<{ id: string; quote: string }>;
}

/** The grounding review, plus what blocked the resume outside it (no name, nothing matched, a placeholder) and, for a `sparse` one, why. */
export type TailoredResumeGrounding = DraftGrounding & { problems: string[]; sparse?: string };

export interface TailoredResumeRequirements {
  direct: string[];
  crossKnowledge: Array<{ from: string; to: string; rationale: string }>;
  unknown: string[];
}

export interface TailoredResumeRecord {
  id: number;
  gigKey: string;
  template: string;
  status: TailoredResumeStatus;
  markdown: string;
  pdfSha256: string;
  citations: TailoredResumeCitation[];
  grounding: TailoredResumeGrounding;
  requirements: TailoredResumeRequirements;
  createdAt: string;
}

type Row = {
  id: number; gig_key: string; template: string; status: TailoredResumeStatus; markdown: string; pdf_sha256: string;
  citations: string; grounding: string; requirements: string; created_at: string;
};

const COLUMNS = "id, gig_key, template, status, markdown, pdf_sha256, citations, grounding, requirements, created_at";
const COLUMNS_WITH_PDF = `${COLUMNS}, pdf`;

const toRecord = (row: Row): TailoredResumeRecord => ({
  id: row.id,
  gigKey: row.gig_key,
  template: row.template,
  status: row.status,
  markdown: row.markdown,
  pdfSha256: row.pdf_sha256,
  citations: JSON.parse(row.citations) as TailoredResumeCitation[],
  grounding: JSON.parse(row.grounding) as TailoredResumeGrounding,
  requirements: JSON.parse(row.requirements) as TailoredResumeRequirements,
  createdAt: row.created_at,
});

export interface SaveTailoredResumeInput {
  gigKey: string;
  template: string;
  status: TailoredResumeStatus;
  markdown: string;
  pdf: Buffer;
  citations: TailoredResumeCitation[];
  grounding: TailoredResumeGrounding;
  requirements: TailoredResumeRequirements;
}

/** Stores a generated resume as a new row and returns it. */
export function saveTailoredResume(input: SaveTailoredResumeInput, opts: DbOption & { now?: string } = {}): TailoredResumeRecord {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const sha = createHash("sha256").update(input.pdf).digest("hex");
  const row = db
    .prepare(
      `INSERT INTO tailored_resumes (gig_key, template, status, markdown, pdf, pdf_sha256, citations, grounding, requirements, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COLUMNS}`,
    )
    .get(
      input.gigKey, input.template, input.status, input.markdown, input.pdf, sha,
      JSON.stringify(input.citations), JSON.stringify(input.grounding), JSON.stringify(input.requirements), now,
    ) as unknown as Row;
  return toRecord(row);
}

export function getTailoredResume(id: number, opts: DbOption = {}): TailoredResumeRecord | null {
  const row = open(opts).prepare(`SELECT ${COLUMNS} FROM tailored_resumes WHERE id = ?`).get(id) as Row | undefined;
  return row ? toRecord(row) : null;
}

/** The PDF bytes exactly as stored. */
export function getTailoredResumePdf(id: number, opts: DbOption = {}): Buffer | null {
  const row = open(opts).prepare("SELECT pdf FROM tailored_resumes WHERE id = ?").get(id) as { pdf: Uint8Array } | undefined;
  return row ? Buffer.from(row.pdf) : null;
}

/** Every resume generated for a gig, newest first. */
export function listTailoredResumes(gigKey: string, opts: DbOption = {}): TailoredResumeRecord[] {
  return (open(opts).prepare(`SELECT ${COLUMNS} FROM tailored_resumes WHERE gig_key = ? ORDER BY id DESC`).all(gigKey) as unknown as Row[]).map(toRecord);
}

/** The id a `resumeUsed` value names when it is a tailored resume (`tailored:<id>`). */
export function tailoredResumeIdFrom(resumeUsed: string | null | undefined): number | null {
  const match = /^tailored:(\d+)$/.exec(resumeUsed?.trim() ?? "");
  return match ? Number(match[1]) : null;
}

/**
 * Records on the application for `gigKey` which tailored resume was sent.
 * Refuses a blocked or sparse resume, a resume generated for another gig, and a gig
 * with no application. Setting the one already recorded changes nothing.
 */
export function attachTailoredResume(gigKey: string, id: number, opts: DbOption = {}): void {
  const db = open(opts);
  withTransaction(db, () => {
    const resume = getTailoredResume(id, { db });
    if (!resume) throw new Error(`No tailored resume ${id}`);
    if (resume.gigKey !== gigKey) throw new Error(`Tailored resume ${id} was generated for "${resume.gigKey}", not "${gigKey}"`);
    if (resume.status !== "ready") throw new Error(`Tailored resume ${id} did not pass the grounding gate${resume.status === "sparse" ? " (too sparse to send)" : ""} and cannot be attached`);
    const result = db.prepare("UPDATE applications SET tailored_resume_id = ? WHERE gig_key = ?").run(id, gigKey);
    if (!result.changes) throw new Error(`No application for "${gigKey}"`);
  });
}

/** Ensures the table exists on `db` (for a caller about to reference it in SQL of its own). */
export function ensureTailoredResumeSchema(db: DatabaseSync): void {
  open({ db });
}
