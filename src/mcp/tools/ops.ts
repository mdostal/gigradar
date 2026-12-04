// Pipeline and source-operations tools (PANT-1556): sweep, reconcile a
// source's application statuses, retry one source, try a custom source
// without saving it, the issues list, and source health.
//
// Secret boundary: run_scan, reconcile_statuses and retry_source run the
// real pipeline, so they (and only they) call loadConfig(), the resolving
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
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { runRadar } from "../../lib/apply/runner.js";
import { KEEPALIVE_TARGETS, keepAliveSession } from "../../lib/auth/session-keepalive.js";
import { checkSessionReadiness, type SessionReadiness } from "../../lib/auth/session-readiness.js";
import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { loadConfig } from "../../lib/config/load.js";
import { readRawConfig } from "../../lib/config/save.js";
import { listIssues, resolveIssue, resolveIssuesForSource } from "../../lib/notify/issues.js";
import { customLlmSource } from "../../lib/sources/custom-llm-source.js";
import { reconcileGoFractionalStatuses } from "../../lib/sources/gofractional-status.js";
import { KNOWN_SOURCES } from "../../lib/sources/origins.js";
import { registerAllSources } from "../../lib/sources/register-all.js";
import { reconcileWellfoundStatuses } from "../../lib/sources/wellfound-status.js";
import { getLastScanCycle, recordScanCycle } from "../../lib/store/scan-cycles.js";
import type { Profile, SourceConfig } from "../../lib/types.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";
import { MISSING_API_KEY_ERROR } from "./drafts.js";

const RECONCILABLE_SOURCES = ["gofractional", "wellfound"] as const;
type ReconcilableSource = (typeof RECONCILABLE_SOURCES)[number];

/** The dashboard's "Sweep now": one radar pass over every enabled source, recorded as a scan cycle. */
export async function runScan(trigger?: "t3-scheduled"): Promise<{ passedCount: number; newCount: number; errors: { sourceId: string; message: string }[]; sessionRefreshFailures?: string[] }> {
  await registerAllSources();
  const config = loadConfig();
  const { passed, errors, newlyInsertedKeys } = await runRadar(config, {}, { credential: resolveLlmCredential() });
  recordScanCycle({
    trigger,
    sourcesTotal: config.sources.filter((s) => s.enabled).length,
    incompleteSourceIds: errors.map((e) => e.sourceId),
  });
  const sessionRefreshFailures: string[] = [];
  for (const target of KEEPALIVE_TARGETS) {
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

/** The dashboard's "Reconcile statuses" action for one source (pulls the site's own application statuses). */
export async function reconcileStatuses(sourceId: ReconcilableSource) {
  const config = loadConfig();
  const source = config.sources.find((s) => s.id === sourceId);
  if (!source) throw new Error(`reconcile_statuses: no "${sourceId}" source configured`);
  return sourceId === "gofractional" ? reconcileGoFractionalStatuses(source) : reconcileWellfoundStatuses(source);
}

/** /issues' "Retry now": re-fetch one source (even if disabled); on success resolve its open issues. */
export async function retrySource(sourceId: string): Promise<{ ok: true; foundCount: number; resolvedIssues: number }> {
  await registerAllSources();
  const config = loadConfig();
  const source = config.sources.find((s) => s.id === sourceId);
  if (!source) throw new Error(`retry_source: no source configured with id "${sourceId}"`);
  const result = await runRadar({ ...config, sources: [{ ...source, enabled: true }] }, {}, { credential: resolveLlmCredential() });
  const failure = result.errors.find((e) => e.sourceId === sourceId);
  if (failure) throw new Error(failure.message);
  const resolvedIssues = resolveIssuesForSource(sourceId);
  return { ok: true, foundCount: result.results.length, resolvedIssues };
}

/** /config's "Test extraction": fetch a custom-LLM source once, persisting nothing. */
export async function testCustomSource(url: string, hint?: string): Promise<{ count: number; titles: string[] }> {
  const credential = resolveLlmCredential();
  if (!credential) throw new Error(MISSING_API_KEY_ERROR);
  const testProfile: Profile = { name: "", roles: [], skills: [], timezone: "UTC" };
  const cfg: SourceConfig = {
    id: "mcp-test-custom-source",
    enabled: true,
    kind: "custom-llm",
    settings: { url, ...(hint ? { hint } : {}) },
  };
  const gigs = await customLlmSource.fetch(cfg, testProfile, credential);
  return { count: gigs.length, titles: gigs.slice(0, 5).map((g) => g.title) };
}

export function listIssuesView(open: boolean = true) {
  return listIssues(open ? { open: true } : {});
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
function rawSources(): RawSource[] {
  const raw = readRawConfig();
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

export function listSourcesView(): { id: string; label: string; enabled: boolean; kind: string | null }[] {
  return rawSources().map((s) => ({ id: s.id, label: labelFor(s.id), enabled: s.enabled, kind: s.kind ?? null }));
}

/**
 * Per configured source: login readiness (the same file/Portunus presence
 * check /config's badges use: no browser, no LLM, never the session
 * contents) and its open-issue count, plus the last scan cycle.
 */
export async function sourceHealth() {
  const openIssues = listIssues({ open: true });
  const sources: { id: string; label: string; enabled: boolean; session: SessionReadiness; openIssues: number }[] = [];
  // Sequential on purpose, like src/app/config/config-data.ts's loop.
  for (const s of rawSources()) {
    const session = await checkSessionReadiness({ id: s.id, enabled: s.enabled, settings: s.settings ?? {} } as SourceConfig);
    sources.push({
      id: s.id,
      label: labelFor(s.id),
      enabled: s.enabled,
      session,
      openIssues: openIssues.filter((i) => i.context?.sourceId === s.id).length,
    });
  }
  return { sources, lastScanCycle: getLastScanCycle() ?? null };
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
    "reconcile_statuses",
    {
      title: "Reconcile application statuses",
      description:
        "Pull your application statuses from GoFractional or Wellfound and update the matching gigs (needs a captured login for that site). Returns which gigs changed.",
      inputSchema: {
        sourceId: z.enum(RECONCILABLE_SOURCES).describe("The source to reconcile: gofractional or wellfound."),
      },
      annotations: WRITE_OPEN_WORLD,
    },
    (args) => runTool(() => reconcileStatuses(args.sourceId)),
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
        "Try extracting gigs from a job-board URL with the LLM custom-source extractor, without saving the source or any gig. Returns how many gigs it found and up to 5 titles. Needs an Anthropic API key set in /config.",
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
      description: "List the issues gigradar raised (source fetch failures, logins that need a human, …). Open issues only by default.",
      inputSchema: { open: z.boolean().optional().describe("true (default) for open issues only, false for every issue.") },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => listIssuesView(args.open ?? true)),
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
      description: "List the configured sources with their label, enabled flag and kind. No settings or secrets.",
      annotations: READ_ONLY,
    },
    () => runTool(listSourcesView),
  );

  server.registerTool(
    "get_source_health",
    {
      title: "Source health",
      description:
        "Per configured source: whether its login session is connected, needs a login, or isn't needed, and how many open issues it has; plus the last scan cycle. Never returns session contents.",
      annotations: READ_ONLY,
    },
    () => runTool(sourceHealth),
  );
}
