// The ONE shared SQLite connection per search profile for this process. Every other file in
// src/lib/store calls getDb() — nothing here or outside this module should
// ever do `new DatabaseSync(...)` at a random call site.
//
// Driver choice: `node:sqlite`, not `better-sqlite3`. On this project's
// target Node (22.x) `node:sqlite` is real but still flag-gated
// (`--experimental-sqlite`) rather than a hard dependency that needs a
// native addon compiled (node-gyp) for every platform/arch/Node ABI
// combination gigradar might run on. That native-compile step is exactly
// the kind of thing that breaks silently on a contributor's machine or CI
// image; the built-in module has no install step at all. The tradeoff is
// living with the experimental flag until it's unflagged upstream — set via
// NODE_OPTIONS in this repo's npm scripts (see package.json).
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { braintrustCompany } from "../sources/braintrust-company.js";
import { getDefaultDbPath, profileDataDir, profileDbPath } from "./path.js";
import { activeProfileId, DEFAULT_PROFILE_ID } from "./profile-context.js";
import { backfillStageHistory, repairUndatedMailRejections } from "./application-stages.js";
import { MARKET_FORENSICS_SCHEMA_SQL, SCHEMA_SQL, PROFILE_SNAPSHOTS_SQL, TRACKER_RUNS_SQL } from "./schema.js";

// `node:sqlite` is loaded via createRequire (not a static `import`) so a
// missing --experimental-sqlite flag surfaces as our own explainable error
// at first *use*, not as an opaque ESM load failure the moment this file is
// imported by anything (e.g. a route that doesn't even touch the store).
const nodeRequire = createRequire(import.meta.url);

/**
 * SQLite will keep retrying a locked write for up to this long before
 * throwing SQLITE_BUSY. This — plus WAL mode — is what lets a Next.js dev
 * server and a separate cron/CLI process share this one file without one of
 * them exploding on a lock collision.
 */
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

// One connection per search profile (#660), keyed by profile id. The
// default profile's is the process-wide connection this module always had.
const connections = new Map<string, { db: DatabaseSyncType; path: string }>();

function loadDatabaseSyncCtor(): typeof DatabaseSyncType {
  try {
    return (nodeRequire("node:sqlite") as typeof import("node:sqlite")).DatabaseSync;
  } catch (e) {
    throw new Error(
      "gigradar store: `node:sqlite` is not available in this Node process. " +
        "On Node 22 it ships behind a flag — run with `NODE_OPTIONS=--experimental-sqlite` " +
        "(or `node --experimental-sqlite ...`); this repo's npm scripts already set it. " +
        `Original error: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** True for a node:sqlite error wrapping SQLITE_BUSY (code 5). */
function isSqliteBusyError(e: unknown): boolean {
  return e instanceof Error && (e as NodeJS.ErrnoException & { errcode?: number }).errcode === 5;
}

/** Synchronous sleep — node:sqlite's API is sync, so a real setTimeout can't be awaited here. */
function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `sql` and, if it throws SQLITE_BUSY, retries with a short backoff
 * until `maxWaitMs` elapses. Needed specifically for the two brand-new
 * connections racing to create the file, then convert it to WAL / create the
 * schema, at the exact same instant — that "cold start" moment can throw
 * SQLITE_BUSY even with `busy_timeout` set, because the exclusivity these
 * statements need is briefly independent of the standard busy handler.
 * (Normal reads/writes after the file exists rely on busy_timeout alone.)
 */
function execWithBusyRetry(db: DatabaseSyncType, sql: string, maxWaitMs: number): void {
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;
  for (;;) {
    try {
      db.exec(sql);
      return;
    } catch (e) {
      attempt += 1;
      if (!isSqliteBusyError(e) || Date.now() >= deadline) throw e;
      sleepSyncMs(Math.min(10 * attempt, 100));
    }
  }
}

function openConnection(dbPath: string, busyTimeoutMs: number): DatabaseSyncType {
  const DatabaseSync = loadDatabaseSyncCtor();
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  // The `timeout` constructor option (busy_timeout) only landed in Node
  // v22.16.0 — on older 22.x it's silently ignored, so the explicit PRAGMA
  // below is what actually installs the busy handler on this repo's target
  // Node version.
  const db = new DatabaseSync(dbPath, { timeout: busyTimeoutMs });
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  // WAL: readers don't block writers and vice versa — the two-process
  // (dev server + cron) scenario this store exists for. In-memory databases
  // don't support WAL and just stay in "memory" mode; that's fine, tests use those.
  // Wrapped in the busy-retry helper: two connections racing to create this
  // file and flip it to WAL for the first time can otherwise collide.
  execWithBusyRetry(db, "PRAGMA journal_mode = WAL", busyTimeoutMs);
  db.exec("PRAGMA foreign_keys = ON");
  // rt-10: older versions froze intake too. Remove only those six triggers
  // on every connection, before any writer runs, even if Sosia is offline.
  for (const table of ["episodes", "corpus_sources"]) {
    for (const operation of ["insert", "update", "delete"]) {
      execWithBusyRetry(db, `DROP TRIGGER IF EXISTS sosia_owns_${table}_${operation}`, busyTimeoutMs);
    }
  }
  execWithBusyRetry(db, SCHEMA_SQL, busyTimeoutMs);
  ensureColumn(db, "inbox_followups", "mail_outcome", "TEXT");
  ensureColumn(db, "inbox_followups", "closure_checked", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "inbox_followups", "sender_domain", "TEXT");
  ensureColumn(db, "inbox_followups", "sender", "TEXT");
  ensureColumn(db, "inbox_followups", "sweep_checked", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "inbox_followups", "assessment_checked", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "inbox_followups", "lead", "TEXT");
  ensureColumn(db, "inbox_followups", "lead_state", "TEXT");
  // #295: 1 when the message is, with high confidence, only an automatic receipt; NULL for mail read before that was decided.
  ensureColumn(db, "inbox_followups", "receipt", "INTEGER");
  // PANT-2895: optional non-blocking scam alert summary JSON attached to inbound mail.
  ensureColumn(db, "inbox_followups", "scam_alert_json", "TEXT");
  ensureColumn(db, "inbox_followups", "recruiter_label", "TEXT");
  ensureColumn(db, "board_message_threads", "recruiter_label", "TEXT");
  ensureColumn(db, "outreach_messages", "about", "TEXT");
  db.exec("CREATE TABLE IF NOT EXISTS scam_templates (fingerprint TEXT PRIMARY KEY)");
  ensureColumn(db, "autofire_decisions", "allowed", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "autofire_decisions", "daily_cap", "INTEGER");
  ensureColumn(db, "scan_cycles", "trigger", "TEXT");
  ensureColumn(db, "gigs", "employment_type", "TEXT");
  ensureColumn(db, "gigs", "matched_profile_ids", "TEXT");
  ensureColumn(db, "gigs", "outcome_reason", "TEXT");
  ensureColumn(db, "gigs", "outcome_source", "TEXT");
  ensureColumn(db, "gigs", "outcome_note", "TEXT");
  ensureColumn(db, "gigs", "matched_group_ids", "TEXT");
  ensureColumn(db, "gigs", "matched_group_tiers", "TEXT");
  ensureColumn(db, "gigs", "ai_flags", "TEXT");
  ensureColumn(db, "gigs", "match_score", "REAL");
  ensureColumn(db, "gigs", "matched_group_scores", "TEXT");
  // rate-band-match-quality epic, match-band-pipeline-and-storage story:
  // new, additive columns mirroring matched_group_tiers/tier's own
  // established shape exactly -- see match-band.ts's own header comment
  // for what these represent.
  ensureColumn(db, "gigs", "matched_group_bands", "TEXT");
  ensureColumn(db, "gigs", "match_band", "TEXT");
  // rank-buckets epic, rank-bucket-ai-overlay story: same additive,
  // nullable-column pattern as matched_group_bands/match_band above.
  ensureColumn(db, "gigs", "comp_anomaly", "TEXT");
  ensureColumn(db, "gigs", "matched_rank_buckets", "TEXT");
  ensureColumn(db, "gigs", "rank_bucket", "TEXT");
  ensureColumn(db, "gigs", "priority_level", "TEXT");
  ensureColumn(db, "gigs", "priority_reasons", "TEXT");
  // new-domain-group-live-verification story: same additive, nullable-
  // column pattern as matched_group_bands above -- see types.ts's
  // Gig.matchedGroupProfileIds doc comment for the real bug this closes
  // (a non-primary group's giglist page had no per-group source for
  // "which profile did this gig clear," only the primary group's own).
  ensureColumn(db, "gigs", "matched_group_profile_ids", "TEXT");
  // PANT-1910: the closing date a source stated, for the daily brief's ranking.
  ensureColumn(db, "gigs", "closes_at", "TEXT");
  // PANT-1960: a posting's off-site apply URL, matched against other boards' listing ids.
  ensureColumn(db, "gigs", "apply_url", "TEXT");
  // PANT-3060: where the board says the work is, as written; read by the gate's Needs.locations rule.
  ensureColumn(db, "gigs", "location", "TEXT");
  // PANT-1965: the board required payment to see or apply; the gig is kept but never applied through the board.
  ensureColumn(db, "gigs", "paywalled", "INTEGER");
  // PANT-3142: the board's listing page sits behind a verification check; it is never read headless.
  ensureColumn(db, "gigs", "visible_browser_only", "INTEGER");
  ensureColumn(db, "gigs", "how_to_apply", "TEXT");
  // #657: pay and engagement type an agent read on the live page; a later scan whose listing shows neither keeps them.
  ensureColumn(db, "gigs", "posting_details", "TEXT");
  // PANT-1961: the match score an aggregator board showed for this gig (0-100), shown beside gigradar's own score; never gates.
  ensureColumn(db, "gigs", "board_match_score", "REAL");
  // PANT-1961: which board gave board_match_score; a merged board listing scores another source's gig.
  ensureColumn(db, "gigs", "board_match_source", "TEXT");
  // PANT-3103: "title-only" when assessGig() judged a gig with no description; explain_gate shows why.
  ensureColumn(db, "gigs", "assessment", "TEXT");
  // #700: how a scan closed the gig, and when its own page was last asked for. No backfill: for NULL the scan's note tells (closingKind() in gigs.ts).
  ensureColumn(db, "gigs", "closed_as", "TEXT");
  ensureColumn(db, "gigs", "page_read_at", "TEXT");
  // How many heuristic pay flags a matching rules run cleared and kept.
  ensureColumn(db, "matching_rules_runs", "flags_cleared", "INTEGER");
  ensureColumn(db, "matching_rules_runs", "flags_remaining", "INTEGER");
  // How many gigs lost a match in the run, and how many kept one because no description is stored.
  ensureColumn(db, "matching_rules_runs", "matches_lost", "INTEGER");
  ensureColumn(db, "matching_rules_runs", "matches_kept", "INTEGER");
  ensureDraftsSubmittingStatus(db);
  ensureApplicantAnswersTopicShape(db);
  ensureColumn(db, "applicant_answers", "saved_by", "TEXT CHECK (saved_by IN ('owner', 'agent'))");
  ensureColumn(db, "issues", "dedupe_key", "TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_issues_open_key ON issues(dedupe_key) WHERE resolved_at IS NULL AND dedupe_key IS NOT NULL");
  ensureApplyQueueColumns(db);
  backfillBraintrustCompanies(db);
  ensureApplicationLedger(db);
  ensureTrackerRunOutcomes(db);
  ensureProfileViews(db);
  ensureMarketForensicsTables(db, busyTimeoutMs);
  return db;
}

// #566: recover archived listings even if they never appear in another scan.
function backfillBraintrustCompanies(db: DatabaseSyncType): void {
  const pending = () => db.prepare("PRAGMA user_version").get()?.user_version === 0;
  if (!pending()) return;
  withTransaction(db, () => {
    if (!pending()) return; // Another opener may have committed while we waited.
    const rows = db.prepare(`
      SELECT key, company, raw FROM gigs
      WHERE source_id = 'braintrust' AND raw IS NOT NULL
    `).all() as { key: string; company: string | null; raw: string }[];
    const fill = db.prepare("UPDATE gigs SET company = ? WHERE key = ?");
    for (const row of rows) {
      if (row.company?.trim()) continue;
      let job: unknown;
      try {
        job = JSON.parse(row.raw);
      } catch {
        continue; // A corrupt payload must not prevent the store opening.
      }
      const company = braintrustCompany(job);
      if (company) fill.run(company, row.key);
    }
    db.exec("PRAGMA user_version = 1");
  });
}

/** Ensures Market Forensics tables and indexes exist idempotently on pre-existing DBs. */
function ensureMarketForensicsTables(db: DatabaseSyncType, busyTimeoutMs: number): void {
  execWithBusyRetry(db, MARKET_FORENSICS_SCHEMA_SQL, busyTimeoutMs);
}

function ensureProfileViews(db: DatabaseSyncType): void {
  const expanded = () => String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'profile_snapshots'").get()?.sql).includes("'pro'");
  if (expanded()) return;
  withTransaction(db, () => {
    if (expanded()) return;
    db.exec(`
      ALTER TABLE profile_snapshots RENAME TO profile_snapshots_old;
      DROP INDEX IF EXISTS idx_profile_snapshots_account;
      ${PROFILE_SNAPSHOTS_SQL}
      INSERT INTO profile_snapshots (id, account_id, platform, view, taken_at, snapshot)
        SELECT id, account_id, platform, view, taken_at, snapshot FROM profile_snapshots_old;
      DROP TABLE profile_snapshots_old;
    `);
  });
}

/** Expand the CHECK constraint on databases that predate partial or parse-failed runs (the newest outcome). */
function ensureTrackerRunOutcomes(db: DatabaseSyncType): void {
  const hasPartial = () => {
    const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'tracker_runs'").get();
    return String(definition?.sql).includes("'parse-failed'");
  };
  if (hasPartial()) return;
  withTransaction(db, () => {
    if (hasPartial()) return;
    db.exec(`
      ALTER TABLE tracker_runs RENAME TO tracker_runs_old;
      DROP INDEX IF EXISTS idx_tracker_runs_tracker;
      ${TRACKER_RUNS_SQL}
      INSERT INTO tracker_runs (id, tracker_id, ran_at, outcome, summary, error)
        SELECT id, tracker_id, ran_at, outcome, summary, error FROM tracker_runs_old;
      DROP TABLE tracker_runs_old;
    `);
  });
}

/**
 * The applications ledger (#288): `applications` gained `stage` and
 * `stage_updated_at`, and every application gets its stage history. On a
 * database from before the ledger this adds the columns and backfills the
 * history once (see `backfillStageHistory()`); afterwards it is one cheap
 * query that finds nothing to do.
 */
function ensureApplicationLedger(db: DatabaseSyncType): void {
  ensureColumn(db, "applications", "stage", "TEXT NOT NULL DEFAULT 'applied'");
  ensureColumn(db, "applications", "stage_updated_at", "TEXT");
  ensureColumn(db, "applications", "cover_letter_used", "TEXT");
  ensureColumn(db, "applications", "answer_set_used", "TEXT");
  ensureColumn(db, "applications", "date_known", "INTEGER NOT NULL DEFAULT 1");
  ensureColumn(db, "applications", "sent_from", "TEXT");
  ensureColumn(db, "applications", "last_inbound_message_at", "TEXT");
  ensureColumn(db, "applications", "replied_since_inbound", "INTEGER");
  ensureColumn(db, "applications", "ats_url", "TEXT");
  ensureColumn(db, "applications", "board_url", "TEXT");
  ensureColumn(db, "applications", "tailored_resume_id", "INTEGER");
  ensureColumn(db, "applications", "discovery_board", "TEXT");
  ensureColumn(db, "applications", "apply_platforms", "TEXT");
  ensureColumn(db, "applications", "tags_provenance", "TEXT CHECK (tags_provenance IN ('recorded', 'backfill-channel', 'backfill-url', 'backfill-source', 'unknown'))");
  ensureColumn(db, "applications", "submitted_precision", "TEXT NOT NULL DEFAULT 'instant' CHECK (submitted_precision IN ('instant','day'))");
  ensureColumn(db, "applications", "approach", "TEXT CHECK (approach IN ('direct_outreach', 'platform_apply', 'referral', 'inbound'))");
  ensureColumn(db, "applications", "approach_provenance", "TEXT CHECK (approach_provenance IN ('recorded', 'backfill-channel-map', 'backfill-interactions', 'backfill-channel', 'backfill-default'))");
  ensureColumn(db, "applications", "snapshot_json", "TEXT");
  ensureColumn(db, "scheduling_requests", "triage", "TEXT CHECK (triage IN ('answered', 'stale', 'owes-reply'))");
  ensureColumn(db, "scheduling_requests", "triage_reason", "TEXT");
  ensureColumn(db, "scheduling_requests", "triaged_at", "TEXT");
  ensureColumn(db, "scheduling_requests", "triage_draft", "TEXT");
  withTransaction(db, () => {
    backfillStageHistory(db);
    repairUndatedMailRejections(db);
  });
}

/**
 * The apply tables changed shape after they were first created
 * (PANT-1863): a database made by the first version has `apply_queue`
 * without `claimed_at`, `claim_seq`, `duplicate_of` and `needs_check`,
 * `apply_attempts` without `claim_seq` and `outcome_unknown`, and `needs_answer` without `scope`.
 * `CREATE TABLE IF NOT EXISTS` never adds them, and every claim would then
 * fail on a missing column. Every column added to these tables after their
 * first CREATE is listed here.
 *
 * `needs_check` replaces reading `last_status = 'interrupted'`: an item an
 * older version left interrupted is flagged when the column is added, so
 * it is still verified before it is filled again.
 */
function ensureApplyQueueColumns(db: DatabaseSyncType): void {
  ensureColumn(db, "stuck_work", "checkpoint_json", "TEXT");
  ensureColumn(db, "apply_queue", "claimed_at", "TEXT");
  ensureColumn(db, "apply_queue", "claim_seq", "INTEGER");
  ensureColumn(db, "apply_queue", "duplicate_of", "INTEGER REFERENCES apply_queue(id)");
  ensureColumn(db, "apply_attempts", "claim_seq", "INTEGER");
  // PANT-3096: browser reports keep what was reported (started/blocked evidence for the stuck detector).
  for (const column of ["gig_key", "status", "reason", "detail", "tab_url"]) ensureColumn(db, "apply_browser_reports", column, "TEXT");
  // #670: the signed-out stretch reads reports by platform and status, and a stuck gig's block by gig.
  db.exec("CREATE INDEX IF NOT EXISTS idx_browser_reports_platform_status ON apply_browser_reports(platform, status, observed_at)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_browser_reports_gig ON apply_browser_reports(gig_key, observed_at)");
  const cols = db.prepare("PRAGMA table_info(apply_queue)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "needs_check")) {
    // The column and its backfill land together or not at all: a crash
    // between them would leave interrupted items unflagged for good.
    // Flagged: every unfinished item that was ever interrupted, whatever
    // was recorded for it afterwards (the old shape lost that knowledge
    // on the next result).
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("ALTER TABLE apply_queue ADD COLUMN needs_check INTEGER NOT NULL DEFAULT 0");
      db.exec(
        `UPDATE apply_queue SET needs_check = 1
         WHERE state <> 'done' AND (last_status = 'interrupted'
           OR EXISTS (SELECT 1 FROM apply_attempts a WHERE a.queue_id = apply_queue.id AND a.status = 'interrupted'))`,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  ensureColumn(db, "apply_attempts", "outcome_unknown", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "needs_answer", "scope", "TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'posting'))");
  // PANT-1966: assessment invite thread, owner decision and reply state.
  ensureColumn(db, "assessment_requests", "mail_source_id", "TEXT");
  ensureColumn(db, "assessment_requests", "mail_account", "TEXT");
  ensureColumn(db, "assessment_requests", "thread_id", "TEXT");
  ensureColumn(db, "assessment_requests", "message_id", "TEXT");
  ensureColumn(db, "assessment_requests", "sender", "TEXT");
  ensureColumn(db, "assessment_requests", "received_at", "INTEGER");
  ensureColumn(db, "assessment_requests", "decision", "TEXT");
  ensureColumn(db, "assessment_requests", "decided_at", "TEXT");
  ensureColumn(db, "assessment_requests", "reply_state", "TEXT");
  ensureColumn(db, "assessment_requests", "reply_draft", "TEXT");
  ensureColumn(db, "assessment_requests", "reply_attempted_at", "TEXT");
  ensureColumn(db, "assessment_requests", "delivery_ref", "TEXT");
  ensureColumn(db, "source_runs", "attested_by", "TEXT");
  ensureColumn(db, "source_runs", "tab_url", "TEXT");
  ensureColumn(db, "source_runs", "listings_seen", "INTEGER");
  ensureColumn(db, "source_runs", "last_listing_url", "TEXT");
}

/**
 * Adds `column` to `table` if it doesn't already exist. Needed because
 * `SCHEMA_SQL`'s `CREATE TABLE IF NOT EXISTS` is a no-op against a DB file
 * that already exists (see schema.ts's own header comment: this repo has no
 * migrations framework, so a shape change under existing data needs an
 * explicit guarded `ALTER TABLE` step here) — this node:sqlite build
 * doesn't support `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` syntax
 * (confirmed: throws a syntax error), so the existence check is done in JS
 * via `PRAGMA table_info` instead of relying on SQL-level idempotency.
 * Returns whether the column was added by this call.
 */
function ensureColumn(db: DatabaseSyncType, table: string, column: string, sqlType: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlType}`);
  return true;
}

/**
 * Adds `'submitting'` to `application_drafts.status`'s CHECK constraint on a
 * pre-existing DB (graduated-auto-fire-trust epic). Unlike ensureColumn()'s
 * plain `ALTER TABLE ... ADD COLUMN`, SQLite cannot ALTER a CHECK constraint
 * in place — the only way to change one is the standard SQLite
 * rebuild-via-temp-table dance: rename the old table out of the way, create
 * a fresh one from SCHEMA_SQL's current (already-updated) definition, copy
 * every row across, drop the renamed original. Wrapped in one transaction so
 * a crash mid-migration never leaves the table half-renamed.
 *
 * Idempotent: checks the table's own stored SQL (sqlite_master.sql) for the
 * literal 'submitting' value before doing anything — a fresh DB (whose
 * application_drafts was just created from the up-to-date SCHEMA_SQL by the
 * exec above) already has it and this is a no-op.
 */
function ensureDraftsSubmittingStatus(db: DatabaseSyncType): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'application_drafts'`)
    .get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'submitting'")) return;

  withTransaction(db, () => {
    db.exec(`ALTER TABLE application_drafts RENAME TO application_drafts_pre_submitting`);
    execWithBusyRetry(db, SCHEMA_SQL, DEFAULT_BUSY_TIMEOUT_MS);
    db.exec(`INSERT INTO application_drafts SELECT * FROM application_drafts_pre_submitting`);
    db.exec(`DROP TABLE application_drafts_pre_submitting`);
  });
}

/**
 * `applicant_answers` briefly existed on `dev` in a second shape
 * (`id`, `question_key`, ... with no `topic`). A database created in that
 * window keeps the old table, because `CREATE TABLE IF NOT EXISTS` never
 * reshapes one, and every answer-memory read would then fail on the missing
 * `topic` column. Rebuild it in the current shape, keeping the rows: the
 * normalised question becomes the topic.
 */
function ensureApplicantAnswersTopicShape(db: DatabaseSyncType): void {
  const cols = (db.prepare(`PRAGMA table_info(applicant_answers)`).all() as Array<{ name: string }>).map((c) => c.name);
  if (cols.length === 0 || cols.includes("topic")) return;

  withTransaction(db, () => {
    db.exec(`ALTER TABLE applicant_answers RENAME TO applicant_answers_pre_topic`);
    execWithBusyRetry(db, SCHEMA_SQL, DEFAULT_BUSY_TIMEOUT_MS);
    db.exec(`INSERT OR IGNORE INTO applicant_answers (topic, question, answer, category, source, saved_by, updated_at)
      SELECT question_key, question, answer, NULL, source,
        CASE WHEN source IN ('owner', 'agent') THEN source END, updated_at FROM applicant_answers_pre_topic`);
    db.exec(`DROP TABLE applicant_answers_pre_topic`);
  });
}

/**
 * `DatabaseSync.isOpen` does not exist on every Node this runs on (Node
 * 22.12, the version CI and the packaged sidecar pin, has no such
 * property). Reading it as "closed" there made every getDb() call open a
 * new connection, and a second connection opened inside withTransaction()
 * waits on the first one's write lock until "database is locked". Only
 * closeDb() closes a connection, and it drops it from the map when it
 * does, so a missing property means open.
 */
function isOpen(db: DatabaseSyncType): boolean {
  return (db as { isOpen?: boolean }).isOpen ?? true;
}

export interface GetDbOptions {
  /** Override the db file path. Defaults to GIGRADAR_DB_PATH env, then the XDG data dir. Pass ":memory:" in tests. */
  path?: string;
  busyTimeoutMs?: number;
}

/**
 * Returns the active search profile's shared connection, opening it on first call.
 * Safe to call from anywhere in src/lib/store; callers elsewhere should go
 * through the query/upsert functions in ./gigs.ts instead of calling this
 * directly, so nothing outside this module ever writes raw SQL.
 */
export function getDb(opts: GetDbOptions = {}): DatabaseSyncType {
  const profileId = activeProfileId();
  const dbPath = opts.path ?? profileDbPathFor(profileId);

  const held = connections.get(profileId);
  if (held && isOpen(held.db)) {
    if (held.path === dbPath) return held.db;
    throw new Error(
      `gigradar store: getDb() already holds a connection open at "${held.path}"; ` +
        `refusing to silently switch to "${dbPath}" in the same process. ` +
        "Call closeDb() first if you really mean to swap databases (tests do this between cases).",
    );
  }

  // A profile's directory is made by addProfile(); a missing one was removed (#660), so do not bring it back.
  if (profileId !== DEFAULT_PROFILE_ID && dbPath !== ":memory:" && !fs.existsSync(profileDataDir(profileId))) {
    throw new Error(`search profile "${profileId}" does not exist`);
  }
  const db = openConnection(dbPath, opts.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  connections.set(profileId, { db, path: dbPath });
  return db;
}

/**
 * The default profile reads GIGRADAR_DB_PATH as before. Another profile's
 * store sits beside it: an in-memory store stays in memory (tests), and a
 * file path gets a `profiles/<id>/gigs.db` next to it, so one profile's
 * rows never land in another's file.
 */
function profileDbPathFor(profileId: string): string {
  const override = process.env.GIGRADAR_DB_PATH;
  if (profileId === DEFAULT_PROFILE_ID) return override ?? getDefaultDbPath();
  if (override === ":memory:") return ":memory:";
  if (override) return path.join(path.dirname(override), "profiles", profileId, "gigs.db");
  return profileDbPath(profileId);
}

/**
 * Opens a connection of its own, never the shared one, with the full schema.
 * For evals that drive store code end to end without touching the owner's
 * store (defaults to an in-memory database). The caller closes it.
 */
export function openIsolatedDb(dbPath = ":memory:", busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS): DatabaseSyncType {
  return openConnection(dbPath, busyTimeoutMs);
}

/** Closes every profile's connection. For tests and graceful shutdown. */
export function closeDb(): void {
  for (const id of [...connections.keys()]) closeProfileDb(id);
}

/** Closes one profile's connection, e.g. before its data directory is deleted. */
export function closeProfileDb(profileId: string): void {
  const held = connections.get(profileId);
  if (held && isOpen(held.db)) held.db.close();
  connections.delete(profileId);
}

const inTransaction = new WeakSet<DatabaseSyncType>();

/**
 * Runs `fn` inside BEGIN IMMEDIATE / COMMIT, rolling back if `fn` throws.
 * A call made while one is already open on the same connection joins it
 * (SQLite has no nested BEGIN), so store functions that each use a
 * transaction can be composed into one: the outermost call commits, and a
 * throw that reaches it rolls the whole thing back.
 *
 * A joined call is NOT a savepoint. If an inner call throws and the outer
 * `fn` catches the error and carries on, whatever the inner call wrote
 * before throwing is committed with the rest. An error from a joined call
 * must be left to propagate out of the outermost one.
 */
export function withTransaction<T>(db: DatabaseSyncType, fn: () => T): T {
  if (inTransaction.has(db)) return fn();
  db.exec("BEGIN IMMEDIATE");
  inTransaction.add(db);
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  } finally {
    inTransaction.delete(db);
  }
}

/**
 * Runs `fn` inside a SAVEPOINT and always rolls back to it, keeping only
 * the return value: a "what would happen" read through store functions
 * that write (check_submit judging a gig it must not keep, PANT-3102).
 * Opens a transaction when none is; store calls inside `fn` join it.
 */
export function withRolledBackSavepoint<T>(db: DatabaseSyncType, fn: () => T): T {
  const outer = inTransaction.has(db);
  db.exec("SAVEPOINT rolled_back_savepoint");
  inTransaction.add(db);
  try {
    return fn();
  } finally {
    // Outside a transaction, releasing the rolled-back savepoint ends the one it opened.
    db.exec("ROLLBACK TO rolled_back_savepoint");
    db.exec("RELEASE rolled_back_savepoint");
    if (!outer) inTransaction.delete(db);
  }
}
