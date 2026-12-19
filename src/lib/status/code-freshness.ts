import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  listProcessRuntimes,
  recordProcessRuntime,
  type DbOption,
  type ProcessLaunchMode,
  type ProcessRole,
  type StoredProcessRuntime,
} from "../store/index.js";

export type { ProcessLaunchMode, ProcessRole, StoredProcessRuntime };

export interface CheckoutState {
  version: string;
  commit: string | null;
  packaged: boolean;
  remoteBehind: number | null;
}

export interface ProcessFreshnessEntry {
  role: ProcessRole;
  version: string;
  commit: string | null;
  startedAt: string;
  launchMode: ProcessLaunchMode;
  packaged: boolean;
  stale: boolean;
  restartStep?: string;
}

export interface CodeFreshnessWarning {
  kind: "stale-process" | "version-mismatch" | "checkout-behind";
  role?: ProcessRole;
  message: string;
  restartStep?: string;
}

export interface CodeFreshnessReport {
  current: CheckoutState;
  processes: ProcessFreshnessEntry[];
  warnings: CodeFreshnessWarning[];
  hasWarnings: boolean;
}

export interface StaleSourceIssueNote {
  messageSuffix: string;
  context: {
    staleCode: true;
    loadedVersion: string;
    loadedCommit: string | null;
    checkoutVersion: string;
    checkoutCommit: string | null;
    restartStep: string;
  };
}

export interface CodeFreshnessDeps {
  db?: DbOption["db"];
  now?: () => number;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  getCheckoutState?: (opts?: { includeRemote?: boolean }) => CheckoutState;
  checkRemoteBehind?: () => number | null;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REMOTE_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedRemoteCheck: { checkedAt: number; behind: number | null } | null = null;
const loadedProcessByRole = new Map<ProcessRole, StoredProcessRuntime>();

/** Test helper: clears in-memory process & remote caches between test cases. */
export function resetCodeFreshnessCache(): void {
  cachedRemoteCheck = null;
  loadedProcessByRole.clear();
}

export function isPackagedBuild(env: Record<string, string | undefined> = process.env): boolean {
  return (
    env.GIGRADAR_PACKAGED === "1" ||
    env.GIGRADAR_TAURI === "1" ||
    Boolean(env.TAURI_ENV_PLATFORM)
  );
}

export function detectLaunchMode(env: Record<string, string | undefined> = process.env): ProcessLaunchMode {
  if (
    env.GIGRADAR_TAURI === "1" ||
    env.GIGRADAR_DESKTOP === "1" ||
    Boolean(env.TAURI_ENV_PLATFORM) ||
    Boolean(env.ELECTRON_RUN_AS_NODE) ||
    Boolean((process.versions as Record<string, string | undefined>).electron)
  ) {
    return "desktop";
  }

  if (
    Boolean(env.INVOCATION_ID) ||
    Boolean(env.JOURNAL_STREAM) ||
    Boolean(env.SYSTEMD_EXEC_PID) ||
    Boolean(env.LAUNCHED_BY_LAUNCHD) ||
    (Boolean(env.XPC_SERVICE_NAME) && env.XPC_SERVICE_NAME !== "0")
  ) {
    return "service";
  }

  return "terminal";
}

export function formatRestartStep(
  role: ProcessRole,
  launchMode: ProcessLaunchMode,
  platform: NodeJS.Platform = process.platform,
): string {
  if (launchMode === "desktop") {
    return "Quit and reopen the gigradar desktop app.";
  }

  if (launchMode === "service") {
    if (role === "mcp") {
      return "Restart your MCP client so it spawns a fresh gigradar MCP server.";
    }
    if (platform === "darwin") {
      return `Restart the launchd service: launchctl kickstart -k gui/$(id -u)/com.gigradar.${role}`;
    }
    return `Restart the systemd service: systemctl restart gigradar-${role}@<account>.service`;
  }

  switch (role) {
    case "scheduler":
      return "Stop the running scheduler (Ctrl+C) and run: npm run scheduler";
    case "dashboard":
      return "Stop the running dashboard (Ctrl+C) and run: npm run build && npm run start";
    case "mcp":
      return "Restart your MCP client (e.g. Claude Code, Claude Desktop, or T3 Code) so it starts a fresh npm run mcp process.";
  }
}

export function readAppVersion(env: Record<string, string | undefined> = process.env): string {
  if (env.GIGRADAR_APP_VERSION && env.GIGRADAR_APP_VERSION.trim()) {
    return env.GIGRADAR_APP_VERSION.trim();
  }
  try {
    const pkgPath = path.join(REPO_ROOT, "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fall through to unknown
  }
  return "0.0.0";
}

export function readGitCommit(cwd: string = REPO_ROOT): string | null {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    return sha || null;
  } catch {
    return null;
  }
}

export function checkGitRemoteBehind(
  opts: { cwd?: string; now?: () => number; force?: boolean } = {},
): number | null {
  const nowMs = (opts.now ?? Date.now)();
  if (!opts.force && cachedRemoteCheck && nowMs - cachedRemoteCheck.checkedAt < REMOTE_CACHE_TTL_MS) {
    return cachedRemoteCheck.behind;
  }

  const cwd = opts.cwd ?? REPO_ROOT;
  let behind: number | null = null;
  try {
    const upstream = execFileSync("git", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();

    if (upstream) {
      try {
        execFileSync("git", ["fetch", "--quiet"], {
          cwd,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          stdio: ["ignore", "ignore", "ignore"],
          timeout: 2500,
        });
      } catch {
        // Offline or unreachable remote: skip without error.
        cachedRemoteCheck = { checkedAt: nowMs, behind: null };
        return null;
      }

      const countStr = execFileSync("git", ["rev-list", "--count", `HEAD..${upstream}`], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      }).trim();
      const parsed = Number.parseInt(countStr, 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        behind = parsed;
      }
    }
  } catch {
    // No remote configured or git unavailable: skip without error.
    behind = null;
  }

  cachedRemoteCheck = { checkedAt: nowMs, behind };
  return behind;
}

export function readCheckoutState(
  opts: { includeRemote?: boolean; env?: Record<string, string | undefined>; now?: () => number; checkRemoteBehind?: () => number | null } = {},
): CheckoutState {
  const env = opts.env ?? process.env;
  const version = readAppVersion(env);
  const packagedEnv = isPackagedBuild(env);
  const commit = packagedEnv ? null : readGitCommit();
  const packaged = packagedEnv || commit === null;
  const remoteBehind =
    !packaged && opts.includeRemote !== false
      ? (opts.checkRemoteBehind ? opts.checkRemoteBehind() : checkGitRemoteBehind({ now: opts.now }))
      : null;

  return { version, commit, packaged, remoteBehind };
}

function formatCodeRef(version: string, commit: string | null, packaged: boolean): string {
  if (packaged || !commit) return `v${version}`;
  return `v${version} (${commit})`;
}

function isProcessStale(proc: StoredProcessRuntime, current: CheckoutState): boolean {
  if (current.packaged || proc.packaged || !current.commit || !proc.commit) {
    return proc.version !== current.version;
  }
  return proc.commit !== current.commit || proc.version !== current.version;
}

/**
 * Records the current process's loaded version, commit, start time, role, and
 * launch mode once at startup. Returns the recorded snapshot (never includes
 * file paths or personal data).
 */
export function registerCurrentProcess(
  role: ProcessRole,
  deps: CodeFreshnessDeps = {},
): StoredProcessRuntime {
  const existing = loadedProcessByRole.get(role);
  if (existing) return existing;

  const env = deps.env ?? process.env;
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const checkout = deps.getCheckoutState
    ? deps.getCheckoutState({ includeRemote: false })
    : readCheckoutState({ includeRemote: false, env, now: deps.now });

  const entry: StoredProcessRuntime = {
    role,
    version: checkout.version,
    commit: checkout.commit,
    startedAt: nowIso,
    launchMode: detectLaunchMode(env),
    packaged: checkout.packaged,
    updatedAt: nowIso,
  };

  loadedProcessByRole.set(role, entry);
  try {
    recordProcessRuntime(entry, { db: deps.db });
  } catch {
    // Store may be unavailable in isolated unit tests; keep in-memory record.
  }
  return entry;
}

/**
 * Evaluates all recorded processes against the current checkout and each other,
 * returning warnings and launch-mode-aware restart instructions.
 */
export function evaluateCodeFreshness(
  deps: CodeFreshnessDeps & { includeRemote?: boolean } = {},
): CodeFreshnessReport {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const current = deps.getCheckoutState
    ? deps.getCheckoutState({ includeRemote: deps.includeRemote })
    : readCheckoutState({
        includeRemote: deps.includeRemote,
        env,
        now: deps.now,
        checkRemoteBehind: deps.checkRemoteBehind,
      });

  let stored: StoredProcessRuntime[] = [];
  try {
    stored = listProcessRuntimes({ db: deps.db });
  } catch {
    stored = [...loadedProcessByRole.values()];
  }

  const warnings: CodeFreshnessWarning[] = [];
  const processes: ProcessFreshnessEntry[] = stored.map((proc) => {
    const stale = isProcessStale(proc, current);
    const restartStep = stale ? formatRestartStep(proc.role, proc.launchMode, platform) : undefined;
    if (stale) {
      const runningRef = formatCodeRef(proc.version, proc.commit, proc.packaged);
      const currentRef = formatCodeRef(current.version, current.commit, current.packaged);
      warnings.push({
        kind: "stale-process",
        role: proc.role,
        message: `Running ${proc.role} is on older code (${runningRef}, started ${proc.startedAt}) than the current checkout (${currentRef}).`,
        restartStep,
      });
    }
    return {
      role: proc.role,
      version: proc.version,
      commit: proc.commit,
      startedAt: proc.startedAt,
      launchMode: proc.launchMode,
      packaged: proc.packaged,
      stale,
      ...(restartStep ? { restartStep } : {}),
    };
  });

  if (processes.length > 1) {
    const distinctRefs = new Set(
      processes.map((p) => formatCodeRef(p.version, p.commit, p.packaged)),
    );
    if (distinctRefs.size > 1) {
      const summary = processes
        .map((p) => `${p.role}=${formatCodeRef(p.version, p.commit, p.packaged)}`)
        .join(", ");
      warnings.push({
        kind: "version-mismatch",
        message: `Running processes disagree on code version (${summary}). Restart stale processes so they match.`,
      });
    }
  }

  if (typeof current.remoteBehind === "number" && current.remoteBehind > 0) {
    warnings.push({
      kind: "checkout-behind",
      message: `Local checkout is ${current.remoteBehind} commit${current.remoteBehind === 1 ? "" : "s"} behind its configured remote.`,
    });
  }

  return {
    current,
    processes,
    warnings,
    hasWarnings: warnings.length > 0,
  };
}

/**
 * Checks whether the current process's loaded code is stale compared to the
 * checkout on disk. When stale, returns a note to attach to source failure
 * issues telling the user to restart before debugging.
 */
export function formatStaleSourceIssueNote(
  role: ProcessRole,
  deps: CodeFreshnessDeps = {},
): StaleSourceIssueNote | null {
  const loaded = loadedProcessByRole.get(role);
  if (!loaded) return null;

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const current = deps.getCheckoutState
    ? deps.getCheckoutState({ includeRemote: false })
    : readCheckoutState({ includeRemote: false, env, now: deps.now });

  if (!isProcessStale(loaded, current)) return null;

  const restartStep = formatRestartStep(role, loaded.launchMode, platform);
  const loadedRef = formatCodeRef(loaded.version, loaded.commit, loaded.packaged);
  const currentRef = formatCodeRef(current.version, current.commit, current.packaged);

  return {
    messageSuffix: `Loaded code is stale (${role} running ${loadedRef} from ${loaded.startedAt}, checkout is ${currentRef}). Restart before debugging: ${restartStep}`,
    context: {
      staleCode: true,
      loadedVersion: loaded.version,
      loadedCommit: loaded.commit,
      checkoutVersion: current.version,
      checkoutCommit: current.commit,
      restartStep,
    },
  };
}
