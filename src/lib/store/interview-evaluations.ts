import { z } from "zod";
import { getDb, withTransaction } from "./db.js";
import { ensureEpisodeSchema } from "./episodes.js";
import type { DbOption } from "./gigs.js";

export const statusSchema = z.enum(["new", "dismissed", "sent_to_suada", "closed"]);
const category = z.enum(["factual_miss", "delivery", "framing", "jargon_gap", "depth"]);
const severity = z.enum(["high", "medium", "low"]);
const phrase = z.string().trim().min(1).max(300);
const score = z.number().int().min(0).max(10);
export const judgmentSchema = z.strictObject({
  turns: z.array(z.strictObject({
    index: z.number().int().nonnegative(),
    topic: phrase,
    accuracy: score, delivery: score, framing: score, depth: score, terminology: score,
    critique: phrase,
    improvements: z.array(z.strictObject({
      category, severity, suggestedFix: phrase, correction: phrase.nullable(),
      nodeId: z.number().int().positive().nullable(),
    })).max(5),
  })).min(1),
});
export type Rating = z.infer<typeof judgmentSchema>["turns"][number];
export type Evidence = { speaker: string; text: string; startSec: number | null; endSec: number | null };
export type ScoredTurn = Omit<Rating, "improvements"> & {
  quote: Evidence;
  improvements: (Rating["improvements"][number] & { nodeName: string | null })[];
};
export type Improvement = ScoredTurn["improvements"][number] & {
  id: number; evaluationId: number; turnIndex: number; conceptTopic: string;
  handoffStatus: z.infer<typeof statusSchema>;
  destination: "suada" | "gigradar";
};
export interface Evaluation {
  id: number;
  episodeId: number;
  roundId: number;
  overallScore: number;
  turns: Omit<ScoredTurn, "improvements">[];
  improvements: Improvement[];
}

const initialized = new WeakSet();
function open(opts: DbOption) {
  const db = opts.db ?? getDb();
  if (initialized.has(db)) return db;
  ensureEpisodeSchema(db);
  withTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS interview_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      episode_id INTEGER NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
      content_hash TEXT NOT NULL,
      round_id INTEGER NOT NULL REFERENCES interview_rounds(id) ON DELETE CASCADE,
      overall_score REAL NOT NULL CHECK(overall_score BETWEEN 0 AND 10),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(episode_id, content_hash)
    );
    CREATE INDEX IF NOT EXISTS evaluations_round ON interview_evaluations(round_id);
    CREATE TABLE IF NOT EXISTS interview_turn_scores (
      evaluation_id INTEGER NOT NULL REFERENCES interview_evaluations(id) ON DELETE CASCADE,
      turn_index INTEGER NOT NULL,
      scorecard TEXT NOT NULL CHECK(json_valid(scorecard)),
      PRIMARY KEY(evaluation_id, turn_index)
    );
    CREATE TABLE IF NOT EXISTS interview_improvement_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      evaluation_id INTEGER NOT NULL,
      turn_index INTEGER NOT NULL,
      category TEXT NOT NULL CHECK(category IN ('factual_miss','delivery','framing','jargon_gap','depth')),
      severity TEXT NOT NULL CHECK(severity IN ('high','medium','low')),
      concept_topic TEXT NOT NULL,
      suggested_fix TEXT NOT NULL,
      correction TEXT,
      node_id INTEGER,
      node_name TEXT,
      handoff_status TEXT NOT NULL DEFAULT 'new' CHECK(handoff_status IN ('new','dismissed','sent_to_suada','closed')),
      FOREIGN KEY(evaluation_id, turn_index) REFERENCES interview_turn_scores ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS improvements_evaluation ON interview_improvement_items(evaluation_id,turn_index);
  `));
  initialized.add(db);
  return db;
}

// An edited transcript invalidates its old scorecard without deleting prior decisions.
const current = "interview_evaluations e JOIN episodes p ON p.id=e.episode_id AND p.content_hash=e.content_hash";

export function listImprovements(filter: { episodeId?: number; roundId?: number; roundIds?: number[]; handoffStatus?: Improvement["handoffStatus"] } = {}, opts: DbOption = {}) {
  const rows = open(opts).prepare(`SELECT i.id, evaluation_id evaluationId, turn_index turnIndex, category, severity,
    concept_topic conceptTopic, suggested_fix suggestedFix, correction, node_id nodeId, node_name nodeName,
    handoff_status handoffStatus, CASE WHEN category IN ('delivery','framing') THEN 'gigradar' ELSE 'suada' END destination
    FROM ${current} JOIN interview_improvement_items i ON i.evaluation_id=e.id
    WHERE e.episode_id=coalesce(?,e.episode_id) AND e.round_id=coalesce(?,e.round_id)
    AND (? IS NULL OR e.round_id IN (SELECT value FROM json_each(?)))
    AND handoff_status=coalesce(?,handoff_status)
    ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,e.id DESC,i.id`)
    .all(filter.episodeId ?? null, filter.roundId ?? null, filter.roundIds ? 1 : null, JSON.stringify(filter.roundIds ?? []), filter.handoffStatus ?? null);
  // node:sqlite rows have a null prototype. React server components require plain objects.
  return rows.map(row => ({ ...row }) as Improvement);
}

export function updateImprovement(id: number, status: Improvement["handoffStatus"], opts: DbOption = {}) {
  const row = open(opts).prepare(`UPDATE interview_improvement_items SET handoff_status=? WHERE id=?
    AND (category NOT IN ('delivery','framing') OR ? != 'sent_to_suada') RETURNING id,handoff_status handoffStatus`)
    .get(statusSchema.parse(status), id, status);
  if (!row) throw new Error("Unknown improvement or local coaching item cannot be sent to Suada.");
  return row;
}

export function getEvaluation(episodeId: number, opts: DbOption = {}): Evaluation | null {
  const db = open(opts);
  const row = db.prepare(`SELECT e.id,e.round_id roundId,e.overall_score overallScore FROM ${current} WHERE e.episode_id=?`)
    .get(episodeId) as Pick<Evaluation, "id" | "roundId" | "overallScore"> | undefined;
  if (!row) return null;
  const turns = db.prepare("SELECT scorecard FROM interview_turn_scores WHERE evaluation_id=? ORDER BY turn_index")
    .all(row.id).map(({ scorecard }) => JSON.parse(String(scorecard)));
  return { ...row, episodeId, turns, improvements: listImprovements({ episodeId }, opts) };
}

export function roundEvaluations(roundId: number, opts: DbOption = {}) {
  return open(opts).prepare(`SELECT e.episode_id FROM ${current} WHERE e.round_id=? ORDER BY e.id DESC`)
    .all(roundId).map(row => getEvaluation(Number(row.episode_id), opts)!);
}

export function saveEvaluation(episodeId: number, hash: string, roundId: number, turns: ScoredTurn[], opts: DbOption = {}) {
  const db = open(opts);
  return withTransaction(db, () => {
    if (!db.prepare("SELECT 1 FROM episodes WHERE id=? AND content_hash=?").get(episodeId, hash))
      throw new Error("Transcript changed during scoring. Try again.");
    const previous = getEvaluation(episodeId, opts);
    if (previous) {
      if (previous.roundId !== roundId) throw new Error("Recording already linked to a different round.");
      return previous;
    }
    const sum = turns.reduce((n, t) => n + t.accuracy + t.delivery + t.framing + t.depth + t.terminology, 0);
    const overall = Math.round(sum * 2 / turns.length) / 10;
    const { lastInsertRowid: id } = db.prepare(`INSERT INTO interview_evaluations
      (episode_id,content_hash,round_id,overall_score) VALUES(?,?,?,?)`).run(episodeId, hash, roundId, overall);
    const scoreTurn = db.prepare("INSERT INTO interview_turn_scores VALUES(?,?,?)");
    const add = db.prepare(`INSERT INTO interview_improvement_items
      (evaluation_id,turn_index,category,severity,concept_topic,suggested_fix,correction,node_id,node_name)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const { improvements, ...turn } of turns) {
      scoreTurn.run(id, turn.index, JSON.stringify(turn));
      for (const item of improvements) add.run(id, turn.index, item.category, item.severity, turn.topic,
        item.suggestedFix, item.correction, item.nodeId, item.nodeName);
    }
    return getEvaluation(episodeId, opts)!;
  });
}
