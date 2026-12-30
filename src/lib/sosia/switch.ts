// GigRadar's half of the switch (so-25 of Sosia's twin-of-its-own epic,
// step 4 of "Moving out of GigRadar" in Sosia's docs/ARCHITECTURE.md).
//
// Sosia decides who owns the career records (`sosia switch`, so-15). GigRadar
// learns it by asking, through the command `Config.sosia` already names
// (`<command> switch state`), and keeps the last answer in `sosia_switch`.
// There is no second setting here: the owner's way back in Sosia flips
// GigRadar on the next ask.
//
// While Sosia owns, every career table refuses writes through SQLite
// triggers, so every writer (the screens, MCP tools, the intake, scripts) is
// refused with a message naming the table, what was tried and since when.
// Nothing is lost silently: the refusal goes back to whoever tried. When
// Sosia says mirror again (the way back, within two weeks), the triggers go
// and the tables are exactly as they were at the switch.
//
// Once the way back is over (Sosia says own, and `wayBackUntil` has passed)
// nothing reads the tables any more: drafts and the tailored resume ask
// Sosia (sosia/resume.ts, PANT-4258). So on that check GigRadar empties them
// once (emptyCareerTables) and keeps the triggers. The tables are emptied,
// never dropped: GigRadar's schema checks would create a dropped table
// again. After that a mirror answer is not followed: there is nothing left
// here to go back to.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { domainsNamed, type RequirementEvidence } from "../career-graph/requirements.js";
import { ensureCareerInterviewSchema } from "../store/career-interviews.js";
import { ensureCorpusSourceSchema } from "../store/corpus-sources.js";
import { getDb, withTransaction } from "../store/db.js";
import { ensureEpisodeSchema } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";
import type { Config, DraftContent, Gig, SosiaConfig } from "../types.js";
import { ProofSchema, readSosia, runSosiaCommand, SOSIA_CONCURRENCY, SosiaUnavailableError, type SosiaProof } from "./compare.js";

/** Every table Sosia's import copies (GRAPH_TABLES and CARRIED_TABLES in its import-gigradar.ts), and the interview's waiting proposals. */
export const SOSIA_OWNED_TABLES = [
  "career_nodes",
  "career_edges",
  "career_skill_versions",
  "career_evidence",
  "career_facets",
  "episodes",
  "corpus_sources",
  "consolidation_proposals",
  "interview_sessions",
  "interview_turns",
  "interview_proposals",
] as const;
export type SosiaOwnedTable = (typeof SOSIA_OWNED_TABLES)[number];

const OPERATIONS = ["insert", "update", "delete"] as const;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** What `sosia switch state` prints. Anything else is not read. */
const StateSchema = z.object({
  mode: z.enum(["mirror", "own"]),
  switchedAt: z.string().regex(ISO).nullable(),
  wayBackUntil: z.string().regex(ISO).nullable(),
});

export interface SosiaSwitchState {
  mode: "mirror" | "own";
  switchedAt: string | null;
  /** Until when the owner can go back. */
  wayBackUntil: string | null;
  /** When Sosia last said so. */
  checkedAt: string;
  /** When GigRadar emptied the tables, after the way back ended. Absent until then. */
  emptiedAt?: string;
}

/** A write GigRadar refused because Sosia owns the table. */
export class CareerTablesReadOnlyError extends Error {
  constructor(
    readonly table: string,
    readonly operation: string,
    readonly since: string,
  ) {
    super(refusal(table, operation, since));
    this.name = "CareerTablesReadOnlyError";
  }
}

const refusal = (table: string, operation: string, since: string) =>
  `GigRadar refused this ${operation} on ${table}: Sosia owns the career records since ${since}, so they are read-only here. Say it in Sosia instead.`;
const REFUSAL = /GigRadar refused this (insert|update|delete) on (\w+): Sosia owns the career records since (\S+?), so/;

/** The refusal a trigger raised, as a named error; null for any other error. */
export function readOnlyRefusal(error: unknown): CareerTablesReadOnlyError | null {
  if (error instanceof CareerTablesReadOnlyError) return error;
  const found = error instanceof Error ? REFUSAL.exec(error.message) : null;
  return found ? new CareerTablesReadOnlyError(found[2]!, found[1]!, found[3]!) : null;
}

const STATE_TABLE = `CREATE TABLE IF NOT EXISTS sosia_switch (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('mirror', 'own')),
  switched_at TEXT,
  way_back_until TEXT,
  checked_at TEXT NOT NULL,
  emptied_at TEXT
) STRICT`;

const ready = new WeakSet<DatabaseSync>();
function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  if (ready.has(db)) return db;
  db.exec(STATE_TABLE);
  // A table from before PANT-4258 has no emptied_at yet.
  if (!(db.prepare("PRAGMA table_info(sosia_switch)").all() as Array<{ name: string }>).some(({ name }) => name === "emptied_at")) {
    db.exec("ALTER TABLE sosia_switch ADD COLUMN emptied_at TEXT");
  }
  ready.add(db);
  return db;
}

/** Sosia's last answer, or null when it was never asked. */
export function readSosiaSwitch(opts: DbOption = {}): SosiaSwitchState | null {
  const row = open(opts).prepare("SELECT mode, switched_at, way_back_until, checked_at, emptied_at FROM sosia_switch WHERE id = 1").get() as
    | { mode: "mirror" | "own"; switched_at: string | null; way_back_until: string | null; checked_at: string; emptied_at: string | null }
    | undefined;
  if (!row) return null;
  const state: SosiaSwitchState = { mode: row.mode, switchedAt: row.switched_at, wayBackUntil: row.way_back_until, checkedAt: row.checked_at };
  return row.emptied_at ? { ...state, emptiedAt: row.emptied_at } : state;
}

/** The switch, when Sosia owns the career records; null while GigRadar does. */
export function sosiaOwnsCareerRecords(opts: DbOption = {}): SosiaSwitchState | null {
  const state = readSosiaSwitch(opts);
  return state?.mode === "own" ? state : null;
}

const triggerName = (table: string, operation: string) => `sosia_owns_${table}_${operation}`;
const sqlText = (text: string) => `'${text.replace(/'/g, "''")}'`;

/**
 * Records Sosia's answer and makes the tables follow it, in one transaction:
 * own installs the refusing triggers on every table (creating a missing one
 * first, so a table made later cannot take writes), mirror removes them.
 */
export function applySosiaSwitch(state: Omit<SosiaSwitchState, "checkedAt" | "emptiedAt">, opts: DbOption & { now?: Date } = {}): SosiaSwitchState {
  const db = open(opts);
  const checkedAt = (opts.now ?? new Date()).toISOString();
  const emptiedAt = readSosiaSwitch({ db })?.emptiedAt;
  if (emptiedAt && state.mode !== "own") throw new Error(emptiedRefusal(emptiedAt));
  if (state.mode === "own") {
    ensureCareerInterviewSchema(db);
    ensureEpisodeSchema(db);
    ensureCorpusSourceSchema(db);
  }
  withTransaction(db, () => {
    db.prepare(
      "INSERT INTO sosia_switch (id, mode, switched_at, way_back_until, checked_at) VALUES (1, ?, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, switched_at = excluded.switched_at, way_back_until = excluded.way_back_until, checked_at = excluded.checked_at",
    ).run(state.mode, state.switchedAt, state.wayBackUntil, checkedAt);
    for (const table of SOSIA_OWNED_TABLES) {
      for (const operation of OPERATIONS) {
        db.exec(`DROP TRIGGER IF EXISTS ${triggerName(table, operation)}`);
        if (state.mode !== "own") continue;
        const message = refusal(table, operation, state.switchedAt ?? "the switch");
        db.exec(`CREATE TRIGGER ${triggerName(table, operation)} BEFORE ${operation.toUpperCase()} ON ${table} BEGIN SELECT RAISE(ABORT, ${sqlText(message)}); END`);
      }
    }
  });
  return emptiedAt ? { ...state, checkedAt, emptiedAt } : { ...state, checkedAt };
}

const emptiedRefusal = (emptiedAt: string) =>
  `GigRadar emptied its career tables on ${emptiedAt}, after the way back ended, so it cannot take the career records back. They are in Sosia.`;

// Children before parents, so no row is left pointing at a deleted one.
const EMPTY_ORDER: readonly SosiaOwnedTable[] = [
  "career_evidence",
  "career_skill_versions",
  "career_facets",
  "career_edges",
  "career_nodes",
  "interview_proposals",
  "interview_turns",
  "interview_sessions",
  "consolidation_proposals",
  "episodes",
  "corpus_sources",
];

/**
 * Empties every table Sosia owns, once, after the way back has ended
 * (Sosia's own answer, `wayBackUntil` passed). The tables stay, and so do
 * the refusing triggers: the delete trigger is lifted for this one
 * transaction and put back. An episode that a GigRadar interview evaluation
 * scores is kept (deleting it would delete the evaluation, which is
 * GigRadar's, not Sosia's); `keptEpisodes` counts them. Does nothing, and
 * returns null, unless Sosia owns, the way back is over and the tables were
 * not emptied yet. An unknown `wayBackUntil` is never "over".
 */
export function emptyCareerTables(opts: DbOption & { now?: Date } = {}): { emptiedAt: string; keptEpisodes: number } | null {
  const db = open(opts);
  const state = readSosiaSwitch({ db });
  const now = opts.now ?? new Date();
  if (state?.mode !== "own" || state.emptiedAt || !state.wayBackUntil || now.getTime() < Date.parse(state.wayBackUntil)) return null;
  const emptiedAt = now.toISOString();
  const since = state.switchedAt ?? "the switch";
  const exists = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
  const scored = exists("interview_evaluations");
  // A table that was never made holds nothing to empty.
  const tables = EMPTY_ORDER.filter(exists);
  let keptEpisodes = 0;
  withTransaction(db, () => {
    for (const table of tables) db.exec(`DROP TRIGGER IF EXISTS ${triggerName(table, "delete")}`);
    for (const table of tables) {
      if (table === "episodes" && scored) {
        db.exec("DELETE FROM episodes WHERE id NOT IN (SELECT episode_id FROM interview_evaluations)");
        keptEpisodes = (db.prepare("SELECT count(*) AS n FROM episodes").get() as { n: number }).n;
      } else {
        db.exec(`DELETE FROM ${table}`);
      }
    }
    for (const table of tables) {
      db.exec(`CREATE TRIGGER ${triggerName(table, "delete")} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, ${sqlText(refusal(table, "delete", since))}); END`);
    }
    db.prepare("UPDATE sosia_switch SET emptied_at = ? WHERE id = 1").run(emptiedAt);
  });
  return { emptiedAt, keptEpisodes };
}

export type SwitchCheck =
  /** `emptied` is set on the check that emptied the tables (emptyCareerTables). */
  | { asked: true; state: SosiaSwitchState; emptied?: { emptiedAt: string; keptEpisodes: number } }
  /** Sosia could not be asked: the last answer stands (null when there is none). */
  | { asked: false; state: SosiaSwitchState | null; reason: string };

/**
 * Asks Sosia who owns the career records and makes GigRadar follow. A Sosia
 * without a switch command (it answers with its usage, exit 2) has never
 * switched. When Sosia cannot be asked the last answer stands: once own was
 * seen, GigRadar never assumes mirror. When Sosia says own and the way back
 * is over, the tables are emptied (emptyCareerTables); after that a mirror
 * answer is not followed and the last answer stands.
 */
export async function checkSosiaSwitch(
  config: SosiaConfig,
  opts: DbOption & { now?: Date; ask?: () => Promise<unknown> } = {},
): Promise<SwitchCheck> {
  const last = readSosiaSwitch(opts);
  let answer: Omit<SosiaSwitchState, "checkedAt">;
  try {
    const { mode, switchedAt, wayBackUntil } = readSosia(StateSchema, await (opts.ask ?? (() => runSosiaCommand(config, ["switch", "state"])))());
    answer = { mode, switchedAt, wayBackUntil };
  } catch (error) {
    const reason = error instanceof SosiaUnavailableError ? error.message : "it could not be asked";
    if (!(error instanceof SosiaUnavailableError && error.exitCode === 2) || last?.mode === "own") return { asked: false, state: last, reason };
    answer = { mode: "mirror", switchedAt: null, wayBackUntil: null };
  }
  if (last?.emptiedAt && answer.mode !== "own") return { asked: false, state: last, reason: emptiedRefusal(last.emptiedAt) };
  if (last && last.mode === answer.mode && last.switchedAt === answer.switchedAt && last.wayBackUntil === answer.wayBackUntil) {
    open(opts).prepare("UPDATE sosia_switch SET checked_at = ? WHERE id = 1").run((opts.now ?? new Date()).toISOString());
  } else {
    applySosiaSwitch(answer, opts);
  }
  // Only on Sosia's own fresh answer: a way back GigRadar could not ask about is never taken as over.
  const emptied = emptyCareerTables(opts);
  const state = readSosiaSwitch(opts)!;
  return emptied ? { asked: true, state, emptied } : { asked: true, state };
}

/** A draft or tailored resume that was not made because Sosia owns the facts and did not answer. GigRadar never falls back to its own tables. */
export class SosiaOwnsCareerFactsError extends Error {
  constructor(
    readonly since: string,
    readonly reason: string,
    /** What was not made: a draft, or a tailored resume (sosia/resume.ts). */
    readonly what: "draft" | "tailored resume" = "draft",
  ) {
    super(`GigRadar no longer keeps its own career facts: Sosia owns them since ${since}. Sosia did not answer (${reason}), so no ${what} was made. Try again once Sosia answers.`);
    this.name = "SosiaOwnsCareerFactsError";
  }
}

export interface SosiaFactsClient {
  /** `<command> named -- <text>`: the owner's skills the text names, each as prove gives it. */
  named(text: string): Promise<SosiaProof[]>;
  prove(skill: string): Promise<SosiaProof>;
  /** `<command> bears -- <name>`: the transferable experience that bears on one skill or domain (PANT-4259). */
  bears(name: string): Promise<SosiaBears>;
}

/** What `sosia bears` prints. Anything else is not read. */
const BearsSchema = z.object({
  answer: z.enum(["transfers", "unknown"]),
  transfers: z.array(z.object({
    from: z.string(),
    fromKind: z.string(),
    to: z.string(),
    edge: z.number().int(),
    rationale: z.string(),
    confirmed: z.boolean(),
  })),
});
export type SosiaBears = z.infer<typeof BearsSchema>;

/** A listing longer than this is cut before it is handed to Sosia as an argument. */
export const NAMED_TEXT_LIMIT = 20_000;

export function sosiaFactsClient(config: SosiaConfig): SosiaFactsClient {
  return {
    named: async (text) => readSosia(z.array(ProofSchema), await runSosiaCommand(config, ["named", "--", text])),
    prove: async (skill) => readSosia(ProofSchema, await runSosiaCommand(config, ["prove", "--", skill])),
    bears: async (name) => readSosia(BearsSchema, await runSosiaCommand(config, ["bears", "--", name])),
  };
}

const FACT = /^sosia:fact\/(\d+)$/;

/** One of Sosia's answers as a draft requirement. proven is direct experience with the evidence that counts; anything else is unknown, never no. */
function requirementOf(requirement: string, proof: SosiaProof): RequirementEvidence {
  const nodeId = Number(FACT.exec(proof.link ?? "")?.[1] ?? NaN);
  if (proof.answer !== "proven" || !Number.isInteger(nodeId)) return { requirement, status: "unknown", direct: [], crossKnowledge: [] };
  const evidence = (proof.evidence ?? [])
    .filter((piece) => piece.counts && piece.stance !== "denies" && !piece.setAside && piece.says)
    .map((piece) => ({ source: piece.link, passage: piece.says!, ownerConfirmed: proof.confirmed === true }));
  return { requirement, status: "direct", direct: [{ nodeId, kind: "skill", name: proof.skill ?? requirement, evidence }], crossKnowledge: [] };
}

/**
 * A draft's requirements once Sosia owns the facts: the owner's skills the
 * listing names (Sosia's `named`), and a prove for every domain the listing's
 * wording points to that was not already named. The same order and limit as
 * careerGraphRequirements(). Every requirement Sosia does not prove is asked
 * once more (Sosia's `bears`): what transfers to it becomes cross-knowledge,
 * never direct experience. A Sosia from before `bears` answers with its usage
 * (exit 2): then no cross-knowledge comes back, as before PANT-4259. Any other
 * question Sosia does not answer throws: the draft stops.
 */
export async function sosiaRequirements(texts: readonly string[], client: SosiaFactsClient, opts: { limit?: number } = {}): Promise<RequirementEvidence[]> {
  const text = texts.join("\n").slice(0, NAMED_TEXT_LIMIT);
  if (!text.trim()) return [];
  const found = new Map<string, RequirementEvidence>();
  for (const proof of await client.named(text)) {
    const name = proof.skill ?? "";
    if (name && !found.has(name.toLowerCase())) found.set(name.toLowerCase(), requirementOf(name, proof));
  }
  const domains = domainsNamed(texts)
    .filter(({ domain, words }) => ![domain, ...words].some((word) => found.has(word.toLowerCase())))
    .map(({ domain }) => domain);
  let next = 0;
  const ask = async () => {
    while (next < domains.length) {
      const domain = domains[next++]!;
      found.set(domain.toLowerCase(), requirementOf(domain, await client.prove(domain)));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SOSIA_CONCURRENCY, domains.length) }, ask));
  await withCrossKnowledge([...found.values()], client);
  const order = { direct: 0, cross_knowledge: 1, unknown: 2 } as const;
  return [...found.values()]
    .sort((a, b) => order[a.status] - order[b.status] || a.requirement.localeCompare(b.requirement))
    .slice(0, opts.limit ?? 12);
}

/** Fills in what transfers to each requirement Sosia does not prove: cross-knowledge, strongest first, as Sosia ranks it. */
async function withCrossKnowledge(requirements: RequirementEvidence[], client: SosiaFactsClient): Promise<void> {
  const open = requirements.filter((requirement) => requirement.status === "unknown");
  let next = 0;
  let known = true;
  const ask = async () => {
    while (known && next < open.length) {
      const requirement = open[next++]!;
      let answer: SosiaBears;
      try {
        answer = await client.bears(requirement.requirement);
      } catch (error) {
        // A Sosia without `bears` answers with its usage: it has nothing to say on transfers, which is not "no".
        if (error instanceof SosiaUnavailableError && error.exitCode === 2) {
          known = false;
          return;
        }
        throw error;
      }
      if (answer.answer !== "transfers" || !answer.transfers.length) continue;
      requirement.status = "cross_knowledge";
      requirement.crossKnowledge = answer.transfers.map(({ edge, from, fromKind, to, rationale, confirmed }) => ({ edgeId: edge, from, fromKind, to, rationale, ownerConfirmed: confirmed }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(SOSIA_CONCURRENCY, open.length) }, ask));
}

export interface DraftFactsOptions extends DbOption {
  now?: Date;
  /** Overrides asking `<command> switch state` (tests). */
  ask?: () => Promise<unknown>;
  /** Overrides the client built from `config.sosia.command` (tests). */
  client?: SosiaFactsClient;
}

/**
 * The career facts a draft is written from, and the note it carries. Undefined
 * while GigRadar owns them: the draft reads its own tables (so-07 behaviour).
 * Once Sosia owns them (asked now; the last answer stands when Sosia cannot
 * be asked), they come from Sosia or the draft stops with
 * SosiaOwnsCareerFactsError before anything is saved. A switch GigRadar
 * already saw holds even with the setting turned off: the way back is in Sosia.
 */
export async function draftCareerFacts(
  gig: Pick<Gig, "title" | "description">,
  config: Pick<Config, "sosia">,
  opts: DraftFactsOptions = {},
): Promise<{ requirements: RequirementEvidence[]; sosia: NonNullable<DraftContent["sosia"]> } | undefined> {
  const settings = config.sosia?.enabled ? config.sosia : undefined;
  const state = settings ? (await checkSosiaSwitch(settings, opts)).state : readSosiaSwitch(opts);
  if (state?.mode !== "own") return undefined;
  const since = state.switchedAt ?? "the switch";
  if (!settings) throw new SosiaOwnsCareerFactsError(since, "the Sosia setting is off");
  try {
    const requirements = await sosiaRequirements([gig.title, gig.description ?? ""], opts.client ?? sosiaFactsClient(settings));
    return { requirements, sosia: { asked: requirements.length, differences: 0, note: `The career facts came from Sosia, which owns them since ${since}.` } };
  } catch (error) {
    throw new SosiaOwnsCareerFactsError(since, error instanceof SosiaUnavailableError ? error.message : "its answer could not be used");
  }
}
