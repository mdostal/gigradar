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
// The tables are not dropped: the tailored resume still builds from them
// (a follow-up moves it to Sosia), and GigRadar's schema checks would
// create a dropped table again.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ensureCareerInterviewSchema } from "../store/career-interviews.js";
import { ensureCorpusSourceSchema } from "../store/corpus-sources.js";
import { getDb, withTransaction } from "../store/db.js";
import { ensureEpisodeSchema } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";
import type { SosiaConfig } from "../types.js";
import { readSosia, runSosiaCommand, SosiaUnavailableError } from "./compare.js";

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
  checked_at TEXT NOT NULL
) STRICT`;

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  db.exec(STATE_TABLE);
  return db;
}

/** Sosia's last answer, or null when it was never asked. */
export function readSosiaSwitch(opts: DbOption = {}): SosiaSwitchState | null {
  const row = open(opts).prepare("SELECT mode, switched_at, way_back_until, checked_at FROM sosia_switch WHERE id = 1").get() as
    | { mode: "mirror" | "own"; switched_at: string | null; way_back_until: string | null; checked_at: string }
    | undefined;
  return row ? { mode: row.mode, switchedAt: row.switched_at, wayBackUntil: row.way_back_until, checkedAt: row.checked_at } : null;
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
export function applySosiaSwitch(state: Omit<SosiaSwitchState, "checkedAt">, opts: DbOption & { now?: Date } = {}): SosiaSwitchState {
  const db = open(opts);
  const checkedAt = (opts.now ?? new Date()).toISOString();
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
  return { ...state, checkedAt };
}

export type SwitchCheck =
  | { asked: true; state: SosiaSwitchState }
  /** Sosia could not be asked: the last answer stands (null when there is none). */
  | { asked: false; state: SosiaSwitchState | null; reason: string };

/**
 * Asks Sosia who owns the career records and makes GigRadar follow. A Sosia
 * without a switch command (it answers with its usage, exit 2) has never
 * switched. When Sosia cannot be asked the last answer stands: once own was
 * seen, GigRadar never assumes mirror.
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
  if (last && last.mode === answer.mode && last.switchedAt === answer.switchedAt && last.wayBackUntil === answer.wayBackUntil) {
    open(opts).prepare("UPDATE sosia_switch SET checked_at = ? WHERE id = 1").run((opts.now ?? new Date()).toISOString());
    return { asked: true, state: { ...last, checkedAt: (opts.now ?? new Date()).toISOString() } };
  }
  return { asked: true, state: applySosiaSwitch(answer, opts) };
}
