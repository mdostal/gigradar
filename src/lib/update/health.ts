// The health check after an update restarts the programs (#667). Each check
// returns plain-language problems; an empty list means healthy. The runner
// rolls back on any problem.
import crypto from "node:crypto";
import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The database opens, passes a quick check and carries the schema marks the new code writes. */
export function checkStore(dbPath: string, expectedSchema: number): string[] {
  const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const quick = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
    if (quick?.quick_check !== "ok") return [`the database fails its check: ${quick?.quick_check ?? "no answer"}`];
    const row = db.prepare("SELECT value FROM store_meta WHERE key = 'schema_version'").get() as { value: number } | undefined;
    if (!row) return ["the database has no schema version recorded"];
    if (Number(row.value) < expectedSchema) return [`the database is at schema ${row.value}, not ${expectedSchema}`];
    return [];
  } catch (error) {
    return [`the database does not open: ${describe(error)}`];
  } finally {
    db?.close();
  }
}

export interface DashboardCheckOptions {
  port: number;
  fetch?: typeof fetch;
  /** How long the dashboard may take to come up. Default 90 seconds. */
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

async function answers(fetcher: typeof fetch, url: string, isHealth: boolean): Promise<string | null> {
  try {
    const response = await fetcher(url, { cache: "no-store", redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!isHealth) {
      await response.body?.cancel();
      return response.status < 500 ? null : `${new URL(url).pathname} answers ${response.status}`;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return `/api/health answers ${response.status}`;
    }
    const body = (await response.json()) as { service?: string; ok?: boolean };
    return body.service === "gigradar" && body.ok === true ? null : "/api/health says the store is not ok";
  } catch (error) {
    return `${new URL(url).pathname} does not answer: ${describe(error)}`;
  }
}

/** `/api/health` reports ok and the shortlist page answers, retried while the dashboard starts. */
export async function checkDashboard(opts: DashboardCheckOptions): Promise<string[]> {
  const fetcher = opts.fetch ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  const until = now() + (opts.timeoutMs ?? 90_000);
  const base = `http://127.0.0.1:${opts.port}`;
  for (;;) {
    const problems = (await Promise.all([answers(fetcher, `${base}/api/health`, true), answers(fetcher, `${base}/`, false)])).filter(
      (problem): problem is string => problem !== null,
    );
    if (problems.length === 0 || now() >= until) return problems;
    await sleep(opts.pollMs ?? 2000);
  }
}

/** The new code's MCP server starts and lists its tools. */
export async function checkMcpTools(listTools: () => Promise<string[]>): Promise<string[]> {
  try {
    const tools = await listTools();
    return tools.length > 0 ? [] : ["the MCP server lists no tools"];
  } catch (error) {
    return [`the MCP server does not list its tools: ${describe(error)}`];
  }
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/**
 * A hash of the schedule, the submit policy and the kill switch, from the
 * raw config document. Compared before and after the update; the values
 * themselves never leave this function.
 */
export function guardedSettingsFingerprint(rawConfig: Record<string, unknown>): string {
  const autoFire = rawConfig.autoFire as Record<string, unknown> | undefined;
  const guarded = stable({
    schedule: rawConfig.schedule ?? null,
    submitPolicy: rawConfig.submitPolicy ?? null,
    killSwitch: autoFire?.killSwitch ?? null,
  });
  return crypto.createHash("sha256").update(JSON.stringify(guarded)).digest("hex");
}
