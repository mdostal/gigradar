// Pipeline and source-operations tools (PANT-1556): sweep, reconcile a
// source's application statuses, retry one source, try a custom source
// without saving it, add a source or turn one on or off (PANT-1558), the
// issues list, and source health.
//
// Secret boundary: run_scan, reconcile_statuses, retry_source, import_source_snapshot, a live
// check_board_setup and import_application_history with gmailSince (#442, to read the mailboxes) run the
// real pipeline, so they call loadConfig(), the resolving
// reader, exactly like the dashboard's Sweep / Reconcile / Retry actions.
// Their results are counts, gig keys and src/lib-authored error messages,
// never a config value. test_custom_source builds its own throwaway
// SourceConfig from the arguments and never reads config at all. Every
// other tool here reads readRawConfig().
//
// Source modules are registered by src/mcp/server.ts's static imports at
// process start; retry_source and run_scan also call registerAllSources()
// (idempotent via the ES module cache), so the handlers work when called
// from a test or another entry point too.
import { currentIssues } from "../../lib/apply/stuck.js";
import { assessFromSavedConfig } from "./assess-option.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { importSourceSnapshot, runRadar } from "../../lib/apply/runner.js";
import { keepaliveTargets, keepAliveSession } from "../../lib/auth/session-keepalive.js";
import { checkSessionReadiness, type SessionReadiness } from "../../lib/auth/session-readiness.js";
import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { runApplicationHistoryImport } from "../../lib/history/run.js";
import { loadConfig } from "../../lib/config/load.js";
import { peekRawConfig, readRawConfig } from "../../lib/config/save.js";
import { type StoredIssue, resolveIssue, resolveIssuesForSource } from "../../lib/notify/issues.js";
import { evaluateCodeFreshness } from "../../lib/status/code-freshness.js";
import { addSource, setSourceEnabled, type AddSourceInput } from "../../lib/sources/add-source.js";
import { customLlmSource } from "../../lib/sources/custom-llm-source.js";
import { deleteRecipe } from "../../lib/sources/custom-source-recipe.js";
import { MATCH_BOARDS, runBoardSetupCheck } from "../../lib/sources/match-board-check.js";
import { KNOWN_SOURCES } from "../../lib/sources/origins.js";
import { registerAllSources } from "../../lib/sources/register-all.js";
import { workdayBoardFromUrl } from "../../lib/sources/workday-cxs.js";
import { mergeGigs, undoGigMerge } from "../../lib/store/gig-merges.js";
import { getLastScanCycle, recordScanCycle } from "../../lib/store/scan-cycles.js";
import { linkSourceRunsToCycle } from "../../lib/store/source-runs.js";
import { latestTrackerRuns } from "../../lib/store/tracker-runs.js";
import { TrackerRowsSchema } from "../../lib/trackers/extract.js";
import { importTrackerRows, importTrackerThreads } from "../../lib/trackers/import.js";
import { TrackerThreadsSchema } from "../../lib/trackers/threads.js";
import { syncTracker } from "../../lib/trackers/reconcile.js";
import { registerAllTrackers } from "../../lib/trackers/register-all.js";
import { listTrackers } from "../../lib/trackers/tracker.js";
import type { Profile, SourceConfig } from "../../lib/types.js";
import { DEFAULT_LIST_LIMIT, READ_ONLY, WRITE, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, listCursorSchema, listLimitSchema, ownerTimeZone, paginateList, runTool } from "../tool-kit.js";
import { redactSecrets } from "./config.js";
import { MISSING_API_KEY_ERROR } from "./drafts.js";

/** The dashboard's "Sweep now": one radar pass over every enabled source, recorded as a scan cycle. */
export async function runScan(trigger?: "t3-scheduled"): Promise<{ passedCount: number; newCount: number; errors: { sourceId: string; message: string }[]; sessionRefreshFailures?: string[] }> {
  await registerAllSources();
  const config = loadConfig();
  const { passed, errors, newlyInsertedKeys, sourceRunIds } = await runRadar(config, {}, { credential: resolveLlmCredential() });
  const cycleId = recordScanCycle({
    trigger,
    sourcesTotal: config.sources.filter((s) => s.enabled).length,
    incompleteSourceIds: errors.map((e) => e.sourceId),
  });
  linkSourceRunsToCycle(sourceRunIds ?? [], cycleId);
  const sessionRefreshFailures: string[] = [];
  for (const target of keepaliveTargets()) {
    if (target.probeOnly) continue;
    const source = config.sources.find((candidate) =>
      candidate.id === target.sourceId && candidate.enabled && candidate.settings?.sessionBackend === "portunus");
    if (!source || errors.some((error) => error.sourceId === target.sourceId)) continue;
    try {
      await keepAliveSession(target, source);
    } catch {
      sessionRefreshFailures.push(target.sourceId);
    }
  }
  return { passedCount: passed.length, newCount: newlyInsertedKeys.length, errors, ...(sessionRefreshFailures.length ? { sessionRefreshFailures } : {}) };
}

/** The dashboard's "Sync statuses" for one registered status tracker: read the board's applications page, reconcile it into the ledger. */
export async function reconcileStatuses(trackerId: string) {
  registerAllTrackers();
  if (!listTrackers().some((t) => t.id === trackerId)) {
    throw new Error(`reconcile_statuses: no status tracker "${trackerId}". Registered: ${listTrackers().map((t) => t.id).join(", ") || "none"}.`);
  }
  return syncTracker(trackerId, loadConfig());
}

/**
 * Every registered status tracker: where its applications list lives, the
 * page-side extractor to evaluate there, whether gigradar can fetch it
 * itself, and how its last run went. Reads no config.
 */
export function trackersView() {
  registerAllTrackers();
  const runs = new Map(latestTrackerRuns().map((r) => [r.trackerId, r]));
  return listTrackers().map((t) => {
    const run = runs.get(t.id);
    return {
      id: t.id,
      label: t.label,
      pageUrls: [...(t.pageUrls ?? [t.listUrl])],
      lists: t.lists ?? {},
      canFetch: t.fetchApplications !== undefined,
      canParseHtml: t.parse !== undefined,
      extractorScript: t.extractorScript ?? null,
      ...(t.threads ? { threads: { pageUrls: [...t.threads.pageUrls], extractorScript: t.threads.extractorScript } } : {}),
      lastRun: run ? { ranAt: run.last.ranAt, outcome: run.last.outcome, summary: run.last.summary } : null,
      lastOkAt: run?.lastOk?.ranAt ?? null,
    };
  });
}

/** /issues' "Retry now": re-fetch one source (even if disabled); on success resolve its open issues. */
export async function retrySource(sourceId: string): Promise<{ ok: true; foundCount: number; resolvedIssues: number }> {
  await registerAllSources();
  const config = loadConfig();
  const source = config.sources.find((s) => s.id === sourceId);
  if (!source) throw new Error(`retry_source: no source configured with id "${sourceId}"`);
  const result = await runRadar({ ...config, sources: [{ ...source, enabled: true }] }, {}, { credential: resolveLlmCredential(), fullConfig: config });
  const failure = result.errors.find((e) => e.sourceId === sourceId);
  if (failure) throw new Error(failure.message);
  const resolvedIssues = resolveIssuesForSource(sourceId);
  return { ok: true, foundCount: result.results.length, resolvedIssues };
}

/** /config's "Test extraction": fetch a custom source once, persisting nothing. A Workday career site needs no LLM credential. */
export async function testCustomSource(url: string, hint?: string): Promise<{ count: number; titles: string[] }> {
  const credential = resolveLlmCredential();
  if (!credential && !workdayBoardFromUrl(url)) throw new Error(MISSING_API_KEY_ERROR);
  const testProfile: Profile = { name: "", roles: [], skills: [], timezone: "UTC" };
  const cfg: SourceConfig = {
    id: "mcp-test-custom-source",
    enabled: true,
    kind: "custom-llm",
    settings: { url, ...(hint ? { hint } : {}) },
  };
  // The throwaway id is shared by every test, so a recipe cached by an
  // earlier test (another url or hint) must not be reused, nor left behind.
  deleteRecipe(cfg.id);
  try {
    const gigs = await customLlmSource.fetch(cfg, testProfile, credential);
    return { count: gigs.length, titles: gigs.slice(0, 5).map((g) => g.title) };
  } finally {
    deleteRecipe(cfg.id);
  }
}

export function listIssuesView(open: boolean = true) {
  return currentIssues(Date.now(), peekRawConfig(), open);
}

export function resolveIssueById(id: string): { id: string; resolved: true } {
  resolveIssue(id);
  return { id, resolved: true };
}

interface RawSource {
  id: string;
  enabled: boolean;
  kind?: string;
  settings?: Record<string, unknown>;
}

/** The raw config's sources[], shape-checked loosely (the raw document may be mid-setup). */
export function rawSources(raw = readRawConfig()): RawSource[] {
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  return sources.flatMap((s): RawSource[] => {
    if (typeof s !== "object" || s === null) return [];
    const r = s as Record<string, unknown>;
    if (typeof r.id !== "string") return [];
    return [
      {
        id: r.id,
        enabled: r.enabled === true,
        kind: typeof r.kind === "string" ? r.kind : undefined,
        settings: typeof r.settings === "object" && r.settings !== null ? (r.settings as Record<string, unknown>) : undefined,
      },
    ];
  });
}

function labelFor(id: string): string {
  return KNOWN_SOURCES.find((s) => s.id === id)?.label ?? id;
}

/**
 * The configured sources with their raw settings: `env:` references as
 * literal strings, a pasted secret value masked the way get_config masks it.
 */
export function listSourcesView(): { id: string; label: string; enabled: boolean; kind: string | null; settings: Record<string, unknown> }[] {
  return rawSources().map((s) => ({
    id: s.id,
    label: labelFor(s.id),
    enabled: s.enabled,
    kind: s.kind ?? null,
    settings: redactSecrets(s.settings ?? {}, "settings") as Record<string, unknown>,
  }));
}

/** add_source's result: the new source (settings masked like list_sources) and what to offer next. */
export function addSourceView(input: AddSourceInput) {
  const added = addSource(input);
  const next = [
    ...(added.source.settings?.customAuth === "browser-session" ? ["This board needs a login: capture one from the dashboard's /config page (login capture isn't available in a thread yet)."] : []),
    ...(added.suggestsGmailDigest ? ["This platform usually emails application updates; connecting Gmail for it is done from the dashboard's /config page."] : []),
    ...(added.suggestsTrackerScaffold ? [`To track applications on this board, capture a login, then run npm run tracker:scaffold -- ${added.source.id} --url <applications-page-url> from the gigradar checkout.`] : []),
  ];
  return {
    id: added.source.id,
    label: added.label,
    enabled: added.source.enabled,
    kind: added.source.kind ?? null,
    settings: redactSecrets(added.source.settings ?? {}, "settings") as Record<string, unknown>,
    next,
  };
}

/**
 * Per configured source: login readiness (the same file/Portunus presence
 * check /config's badges use: no browser, no LLM, never the session
 * contents) and its open-issue count, plus the last scan cycle.
 */
export async function sourceHealth() {
  const config = peekRawConfig();
  const openIssues = currentIssues(Date.now(), config);
  const sources: { id: string; label: string; enabled: boolean; session: SessionReadiness; openIssues: number; stuckIssues: StoredIssue[] }[] = [];
  // Sequential on purpose, like src/app/config/config-data.ts's loop.
  for (const s of rawSources(config)) {
    const stuckIssues = openIssues.filter(i => i.context?.kind === "stuck-application" && i.context.discoveryBoard === s.id);
    const session = await checkSessionReadiness({ id: s.id, enabled: s.enabled, settings: s.settings ?? {} } as SourceConfig);
    sources.push({
      id: s.id,
      label: labelFor(s.id),
      enabled: s.enabled,
      session,
      openIssues: openIssues.filter((i) => i.context?.sourceId === s.id).length + stuckIssues.length,
      stuckIssues,
    });
  }
  return {
    sources,
    // Every stuck application, board or not: the count get_apply_overview and open_today show (PANT-3136).
    stuckCount: openIssues.filter(i => i.context?.kind === "stuck-application").length,
    lastScanCycle: getLastScanCycle() ?? null,
    codeFreshness: evaluateCodeFreshness(),
  };
}

export function registerOpsTools(server: McpServer): void {
  server.registerTool(
    "run_scan",
    {
      title: "Run a scan (sweep)",
      description:
        "Runs one radar scan across every enabled, configured source: fetches current listings, gates them against your needs, tiers them by role-area fit, and persists the results. Slow and network-bound (it makes real HTTP requests to every enabled source) — don't call it repeatedly in a tight loop. Returns passed and newly found counts and any per-source errors, never a secret value.",
      inputSchema: {
        trigger: z.literal("t3-scheduled").optional().describe("Set only in the configured daily T3 sweep."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => runScan(args.trigger)),
  );

  server.registerTool(
    "import_application_history",
    {
      title: "Import application history",
      description:
        "Import applications sent before gigradar recorded them (#442): a LinkedIn data export's Jobs/Job Applications.csv (resume and screening answers kept), and with gmailSince the receipts and rejections in every enabled Gmail mailbox since that date (LinkedIn, ATS and board receipts, relayed employer replies, rejection-only proof; insurance, loan, survey and welcome mail skipped). Each row is added, fills only the empty fields of the application already on record, or is counted as a duplicate, so re-running it changes nothing. A row with no job URL or title is reported as unresolved, never invented. upsertCohort stores estimated volume in application_cohorts, never as applications. Returns the diff report (added, enriched, deduped, skippedNoise, unresolved) and the mailboxes read, never a secret. Reads Gmail over the network only with gmailSince; dryRun writes nothing.",
      inputSchema: {
        linkedinCsvPath: z.string().trim().min(1).optional().describe("Local path of the export's Jobs/Job Applications.csv."),
        gmailSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Read Gmail mail received since this date (YYYY-MM-DD)."),
        mailboxes: z.array(z.string().trim().min(1)).optional().describe("Only these Gmail mailbox source ids; default every enabled one."),
        dryRun: z.boolean().optional().describe("Report what would change and write nothing."),
        upsertCohort: z.object({
          cohortKey: z.string().trim().min(1).max(100),
          label: z.string().trim().min(1).max(200),
          platform: z.string().trim().min(1).max(100),
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          verifiedRelayedCount: z.number().int().min(0).optional(),
          estimatedMin: z.number().int().min(0).nullable().optional(),
          estimatedMax: z.number().int().min(0).nullable().optional(),
          evidenceNotes: z.string().trim().max(2000).nullable().optional().describe("What the estimate rests on. Never a secret."),
        }).optional().describe("An estimated, unconfirmed cohort (such as a blast service's window) to store or replace by cohortKey."),
      },
      annotations: { ...WRITE_OPEN_WORLD, idempotentHint: true },
    },
    (args) => runTool(async () => {
      const run = await runApplicationHistoryImport(args, { loadConfig });
      // The full detail list can be thousands of rows; the counts and the rows that need a look are what an agent acts on.
      const details = run.report.details.filter((d) => d.result !== "deduped" && d.result !== "noise");
      return { ...run, report: { ...run.report, details: details.slice(0, 200), detailsOmitted: Math.max(0, details.length - 200) } };
    }),
  );

  server.registerTool(
    "reconcile_statuses",
    {
      title: "Reconcile application statuses",
      description:
        "Pull your application statuses from one board's own applications page (any registered status tracker, e.g. gofractional or wellfound; needs a captured login for that site) and reconcile them into the applications ledger. Returns what moved, what was newly found on the board, what was already current, rows it could not place and labels it does not know. To import messaging instead, give threadRows (from the messaging extractor) or threadHtml. Message previews are kept in local thread storage.",
      inputSchema: {
        sourceId: z.string().min(1).describe("The status tracker's id (usually the source id): gofractional, wellfound, or any other registered tracker."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => reconcileStatuses(args.sourceId)),
  );

  server.registerTool(
    "list_trackers",
    {
      title: "List status trackers",
      description:
        "Every registered status tracker (a board's own applications page): its id, the page URLs that hold the list, whether gigradar can fetch it itself, its last run, and extractorScript, a JavaScript expression that returns the page's rows as JSON when evaluated in that page in any signed-in browser. Pass those rows to import_tracker_rows. When present, threads lists the messaging page URLs and extractor for threadRows imports.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => runTool(() => trackersView()),
  );

  server.registerTool(
    "import_tracker_rows",
    {
      title: "Import a board's application rows",
      description:
        "Reconcile rows from a board's applications page that some signed-in browser already read, through the same reconciler reconcile_statuses uses. Give rows (what the tracker's extractorScript from list_trackers returned in that page) or html (a saved copy of one applications page), never both. For a board with more than one list page, import each page. Opens no browser and no network connection, reads config only to judge a gig first found here (its tier, band and score), and importing the same rows twice changes nothing the second time. The rows are kept as a dated snapshot. Returns what moved, what was newly found, what was already current, rows it could not place and labels it does not know. To import messaging instead, give threadRows (from the messaging extractor) or threadHtml. Message previews are kept in local thread storage.",
      inputSchema: {
        trackerId: z.string().min(1).describe("The status tracker's id (from list_trackers)."),
        rows: TrackerRowsSchema.optional().describe("Rows as the tracker's extractorScript returned them. An empty array says the list is empty."),
        html: z.string().min(1).max(20_000_000).optional().describe("A saved copy of one applications page, instead of rows."),
        reportedRows: z.number().int().nonnegative().optional().describe("The total reported by the board for these rows."),
        threadRows: TrackerThreadsSchema.optional().describe("Rows from the messaging extractor in list_trackers."),
        threadHtml: z.string().min(1).max(20_000_000).optional().describe("Saved messaging page HTML, instead of threadRows."),
        takenAt: z.string().optional().describe("When the page was read (ISO 8601). Defaults to now."),
        list: z.string().max(100).optional().describe("Which of the board's lists the page is, for rows that do not say (LinkedIn: applied, interview, in_progress for the page at ?stage=draft, saved, archived)."),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => {
      if (args.threadRows !== undefined || args.threadHtml !== undefined) {
        if (args.rows !== undefined || args.html !== undefined || args.list !== undefined || args.reportedRows !== undefined) {
          throw new Error("Import messaging and application pages in separate calls.");
        }
        return importTrackerThreads(args.trackerId, { rows: args.threadRows, html: args.threadHtml, takenAt: args.takenAt });
      }
      return importTrackerRows(
        args.trackerId,
        { rows: args.rows, html: args.html, takenAt: args.takenAt, list: args.list, reportedRows: args.reportedRows },
        { assess: assessFromSavedConfig(), timeZone: ownerTimeZone() },
      );
    }),
  );

  server.registerTool(
    "import_source_snapshot",
    {
      title: "Import a board's job listings",
      description: "Run the configured source's normal match, tier and store steps on a saved HTML listing page or the JSON listings from its browser extractor. Get the extractor with npm run sources:import -- --source <id> --print-extractor. Importing a page leaves unseen gigs untouched.",
      inputSchema: {
        sourceId: z.string().min(1),
        listings: z.array(z.unknown()).max(5000).optional(),
        html: z.string().min(1).max(20_000_000).optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ sourceId, listings, html }) => runTool(async () => {
      await registerAllSources();
      return importSourceSnapshot(loadConfig(), sourceId, { listings, html }, {}, resolveLlmCredential());
    }),
  );

  server.registerTool(
    "check_board_setup",
    {
      title: "Check a matching board's setup",
      description: "For an aggregator board that ranks jobs against its own stored resume and preferences (TalentHop, Jobgether): report a missing resume, preferences (roles, pay floor, work mode, seniority, schedule, location) that differ from your config, and match scores that look unconfigured, with the exact settings to change. Reads the board's preferences page through the source's browser session unless `preferencesHtml` (a saved page) is given; scores come from `matchesHtml` or the board's stored gigs. Raises or resolves a warning issue.",
      inputSchema: {
        sourceId: z.enum(MATCH_BOARDS.map((board) => board.spec.id) as [string, ...string[]]),
        preferencesHtml: z.string().min(1).max(20_000_000).optional(),
        matchesHtml: z.string().min(1).max(20_000_000).optional(),
        skipPreferences: z.boolean().optional().describe("Only check the match scores."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    ({ sourceId, preferencesHtml, matchesHtml, skipPreferences }) => runTool(async () => {
      // A live read needs the source's session settings resolved; the report holds no config value.
      const live = preferencesHtml === undefined && !skipPreferences;
      const config = live ? loadConfig() : readRawConfig() as unknown as Parameters<typeof runBoardSetupCheck>[0];
      return runBoardSetupCheck(config, sourceId, { preferencesHtml, matchesHtml, skipPreferences });
    }),
  );

  server.registerTool(
    "merge_gigs",
    {
      title: "Merge duplicate gigs",
      description: "Fold two records for one posting into the chosen gig. Keeps a local snapshot and returns the merge ID for undo_gig_merge.",
      inputSchema: {
        keepKey: z.string().min(1).describe("The opaque gig key to keep."),
        duplicateKey: z.string().min(1).describe("The opaque gig key for the duplicate posting."),
      },
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    ({ keepKey, duplicateKey }) => runTool(() => mergeGigs(keepKey, duplicateKey)),
  );

  server.registerTool(
    "undo_gig_merge",
    {
      title: "Undo a gig merge",
      description: "Restore both gig records from the snapshot for a merge ID. Refuses to overwrite edits made after the merge.",
      inputSchema: { id: z.number().int().positive() },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id }) => runTool(() => undoGigMerge(id)),
  );

  server.registerTool(
    "retry_source",
    {
      title: "Retry one source",
      description:
        "Re-fetch a single configured source right now (even if it's disabled) and store what it finds. On success its open issues are resolved; on failure the source's error comes back.",
      inputSchema: { sourceId: z.string().min(1).describe("The configured source id (from list_sources).") },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => retrySource(args.sourceId)),
  );

  server.registerTool(
    "test_custom_source",
    {
      title: "Test a custom source",
      description:
        "Try extracting gigs from a job-board URL with the custom-source extractor, without saving the source or any gig. Returns how many gigs it found and up to 5 titles. A Workday career site (<tenant>.wdN.myworkdayjobs.com) is read from its public JSON endpoint; any other page needs an LLM credential set in /config.",
      inputSchema: {
        url: z.string().url().describe("The job-board page to extract from."),
        hint: z.string().optional().describe("Optional extraction hint (e.g. which section lists the roles)."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => testCustomSource(args.url, args.hint)),
  );

  server.registerTool(
    "list_issues",
    {
      title: "List issues",
      description: `List current stuck applications first, then other issues. A stuck: ID is derived until the next sweep. Clear the underlying blocker to resolve it. Open issues only by default. Returns { issues, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
      inputSchema: {
        open: z.boolean().optional().describe("true (default) for open issues only, false for every issue."),
        limit: listLimitSchema,
        cursor: listCursorSchema,
      },
      annotations: READ_ONLY,
    },
    (args) =>
      runTool(() => {
        const page = paginateList(listIssuesView(args.open ?? true), { limit: args.limit, cursor: args.cursor });
        return { issues: page.items, total: page.total, nextCursor: page.nextCursor };
      }),
  );

  server.registerTool(
    "resolve_issue",
    {
      title: "Resolve issue",
      description: "Mark one issue resolved by its id (from list_issues).",
      inputSchema: { id: z.string().min(1).describe("The issue id from list_issues.") },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => resolveIssueById(args.id)),
  );

  server.registerTool(
    "list_sources",
    {
      title: "List sources",
      description:
        "List the configured sources with their label, enabled flag, kind and raw settings (`env:` references as literal strings; a pasted secret value shows as \"[redacted]\"). Never a resolved secret.",
      annotations: READ_ONLY,
    },
    () => runTool(listSourcesView),
  );

  server.registerTool(
    "set_source_enabled",
    {
      title: "Turn a source on or off",
      description:
        "Enable or disable one configured source (ids from list_sources). Its settings are kept; a disabled source is skipped by run_scan. Idempotent. Changes only what gets scanned: anything applied to from it still follows the owner's submit policy (submitPolicy, kill switch, cap), so no separate confirmation is needed.",
      inputSchema: {
        sourceId: z.string().min(1).describe("The configured source id (from list_sources)."),
        enabled: z.boolean(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    (args) => runTool(() => setSourceEnabled(args.sourceId, args.enabled)),
  );

  server.registerTool(
    "add_source",
    {
      title: "Add a source",
      description:
        "Add an enabled source to config.json: either a preset (presetId from list_source_presets; pass url to point an ATS preset at one company's page, since preset urls are placeholders) or a custom LLM source for any listings page (sourceId + url, optional hint; try it with test_custom_source first). A taken id gets a -2, -3, … suffix. Returns the new source and `next` steps (login capture, Gmail, tracking) that stay on the dashboard. Adding a source only widens what gets scanned; anything applied to from it still follows the owner's submit policy (submitPolicy, kill switch, cap), so no separate confirmation is needed. Never put a secret in url or hint.",
      inputSchema: {
        presetId: z.string().min(1).optional().describe("A preset id from list_source_presets."),
        sourceId: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes").optional().describe("For a custom source: the id to give it."),
        url: z.string().url().optional().describe("The listings page. Required for a custom source; replaces a preset's placeholder url."),
        hint: z.string().optional().describe("Optional extraction hint for the LLM extractor."),
      },
      annotations: WRITE,
    },
    (args) =>
      runTool(() => {
        if (args.presetId !== undefined) {
          if (args.sourceId !== undefined) throw new Error("add_source: pass presetId or sourceId, not both.");
          return addSourceView({ presetId: args.presetId, url: args.url, hint: args.hint });
        }
        if (args.sourceId === undefined || args.url === undefined) throw new Error("add_source: either presetId, or sourceId + url, is required.");
        return addSourceView({ sourceId: args.sourceId, url: args.url, hint: args.hint });
      }),
  );

  server.registerTool(
    "get_source_health",
    {
      title: "Source health",
      description:
        "Per configured source: whether its login session is connected, needs a login, or isn't needed, its open issue count and stuck applications, plus the last scan cycle. Never returns session contents.",
      annotations: READ_ONLY,
    },
    () => runTool(sourceHealth),
  );
}
