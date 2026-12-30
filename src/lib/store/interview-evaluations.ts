import { learningPreview } from "../episodes/learning-signals.js";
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
  observedAt: string; interviews: number; verifiedAt: string | null;
  roundType: string; interviewedAt: string;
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
    CREATE TABLE IF NOT EXISTS interview_learning_signals (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL REFERENCES interview_improvement_items(id) ON DELETE CASCADE,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      queued_at TEXT NOT NULL,
      verified_at TEXT
    );
    CREATE INDEX IF NOT EXISTS signals_item ON interview_learning_signals(item_id);
    CREATE INDEX IF NOT EXISTS improvements_evaluation ON interview_improvement_items(evaluation_id,turn_index);
  `));
  initialized.add(db);
  return db;
}

// An edited transcript invalidates its old scorecard without deleting prior decisions.
const current = "interview_evaluations e JOIN episodes p ON p.id=e.episode_id AND p.content_hash=e.content_hash";

export function listImprovements(filter: { episodeId?: number; roundId?: number; roundIds?: number[]; handoffStatus?: Improvement["handoffStatus"] } = {}, opts: DbOption = {}) {
  const rows = open(opts).prepare(`WITH recurrence AS (
    SELECT lower(trim(json_extract(t.scorecard,'$.topic'))) topic,count(DISTINCT e.episode_id) interviews
    FROM ${current} JOIN interview_turn_scores t ON t.evaluation_id=e.id GROUP BY 1
  )
  SELECT i.id, strftime('%Y-%m-%dT%H:%M:%SZ',e.created_at) observedAt, interviews,
    (SELECT type FROM interview_rounds WHERE id=e.round_id) roundType, date(p.occurred_at) interviewedAt,
    (SELECT max(verified_at) FROM interview_learning_signals WHERE item_id=i.id) verifiedAt, evaluation_id evaluationId, turn_index turnIndex, category, severity,
    concept_topic conceptTopic, suggested_fix suggestedFix, correction, node_id nodeId, node_name nodeName,
    handoff_status handoffStatus, CASE WHEN category IN ('delivery','framing') THEN 'gigradar' ELSE 'suada' END destination
    FROM ${current} JOIN interview_improvement_items i ON i.evaluation_id=e.id
    JOIN recurrence ON topic=lower(trim(i.concept_topic))
    WHERE e.episode_id=coalesce(?,e.episode_id) AND e.round_id=coalesce(?,e.round_id)
    AND (? IS NULL OR e.round_id IN (SELECT value FROM json_each(?)))
    AND handoff_status=coalesce(?,handoff_status)
    ORDER BY CASE severity WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,e.id DESC,i.id`)
    .all(filter.episodeId ?? null, filter.roundId ?? null, filter.roundIds ? 1 : null, JSON.stringify(filter.roundIds ?? []), filter.handoffStatus ?? null);
  // node:sqlite rows have a null prototype. React server components require plain objects.
  return rows.map(row => ({ ...row }) as Improvement);
}

export function queueLearning(ids: number[], opts: DbOption = {}, preview?: string) {
  const db = open(opts);
  return withTransaction(db, () => {
    const requested = new Set(ids);
    const items = listImprovements({}, opts).filter(i => requested.has(i.id));
    if (!items.length || items.length !== requested.size || items.some(i =>
      i.destination !== "suada" || i.evaluationId !== items[0]!.evaluationId ||
      !["new", "sent_to_suada"].includes(i.handoffStatus)))
      throw new Error("Unknown improvement, inactive item or local coaching item cannot be sent to Suada.");
    const turn = db.prepare("SELECT scorecard FROM interview_turn_scores WHERE evaluation_id=? AND turn_index=?");
    const scorecard = (item: Improvement) => JSON.parse(String(turn.get(item.evaluationId, item.turnIndex)!.scorecard));
    if (preview !== undefined && JSON.stringify(items.map(item => learningPreview(item, scorecard(item)))) !== preview)
      throw new Error("Learning signals changed. Refresh to review the updated preview.");
    const insert = db.prepare("INSERT INTO interview_learning_signals(item_id,payload,queued_at) VALUES(?,?,?)");
    const now = new Date().toISOString();
    const groups = items.map(item => learningPreview(item, scorecard(item), now));
    for (const [index, item] of items.entries()) {
      if (item.handoffStatus === "sent_to_suada" &&
          db.prepare("SELECT 1 FROM interview_learning_signals WHERE item_id=?").get(item.id)) continue;
      for (const signal of groups[index]!) {
        insert.run(item.id, JSON.stringify(signal), now);
      }
      db.prepare("UPDATE interview_improvement_items SET handoff_status='sent_to_suada' WHERE id=?").run(item.id);
    }
  });
}

export function updateImprovement(id: number, status: Improvement["handoffStatus"], opts: DbOption = {}) {
  const db = open(opts);
  statusSchema.parse(status);
  if (status === "sent_to_suada") queueLearning([id], opts);
  else withTransaction(db, () => {
    const row = db.prepare("SELECT handoff_status FROM interview_improvement_items WHERE id=?").get(id);
    if (!row) throw new Error("Unknown improvement.");
    if (row.handoff_status === status) return;
    db.prepare("DELETE FROM interview_learning_signals WHERE item_id=?").run(id);
    db.prepare("UPDATE interview_improvement_items SET handoff_status=? WHERE id=?").run(status, id);
  });
  return { id, handoffStatus: status };
}

const signals = `${current} JOIN interview_improvement_items i ON i.evaluation_id=e.id
  JOIN interview_learning_signals s ON s.item_id=i.id`;

export function learningPage(after: number, limit: number, opts: DbOption = {}) {
  const rows = open(opts).prepare(`SELECT seq,payload FROM ${signals}
    WHERE i.handoff_status='sent_to_suada' AND seq>? ORDER BY seq LIMIT ?`).all(after, limit);
  return { items: rows.map(r => JSON.parse(String(r.payload))), last: Number(rows.at(-1)?.seq ?? after) };
}

const base = { concept: z.string().trim().min(1), at: z.iso.datetime({ offset: true }) };
export const learningEvent = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("learning.marked"), attempts: z.number().int().positive() }),
  z.strictObject({ ...base, type: z.literal("learning.mastery.changed"),
    from: z.number().min(0).max(1), to: z.number().min(0).max(1) }),
]);

export const approval = z.strictObject({
  approved: z.literal(true), sourceRef: z.string().regex(/^interview-gap-[1-9]\d*$/),
  event: learningEvent, verifiedAttempts: z.number().int().positive().optional(),
});

export function acceptLearning(input: z.infer<typeof approval>, opts: DbOption = {}) {
  const { event, sourceRef, verifiedAttempts } = approval.parse(input);
  if (event.type === "learning.mastery.changed" && (!verifiedAttempts || event.to <= event.from || event.to < 0.7))
    throw new Error("Expected passing mastery gained through Suada attempts.");
  const db = open(opts);
  return withTransaction(db, () => {
    const row = db.prepare(`SELECT i.id, s.seq, queued_at, verified_at FROM ${signals}
      WHERE i.id=? AND json_extract(payload,'$.sourceRef')=? AND json_extract(payload,'$.subject')=?`)
      .get(Number(sourceRef.split("-").at(-1)), sourceRef, event.concept);
    if (!row || Date.parse(event.at) < Date.parse(String(row.queued_at)) || Date.parse(event.at) > Date.now())
      throw new Error("No matching current Suada gap at that time.");
    if (!row.verified_at) {
      const changed = db.prepare(`UPDATE interview_improvement_items SET handoff_status='closed'
        WHERE id=? AND handoff_status='sent_to_suada'`).run(row.id!);
      if (!changed.changes) throw new Error("Gap is no longer queued.");
      db.prepare("UPDATE interview_learning_signals SET verified_at=? WHERE seq=?").run(event.at, row.seq!);
    }
    return { sourceRef, handoffStatus: "closed" };
  });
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
