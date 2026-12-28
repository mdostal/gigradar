import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openIsolatedDb } from "../store/db.js";
import {
  listProcessInstances,
  pruneProcessInstances,
  removeProcessInstance,
  writeProcessInstance,
  type DbOption,
  type ProcessInstance,
  type ProcessLaunchMode,
  type ProcessRole,
} from "../store/index.js";
import { getDefaultDbPath } from "../store/path.js";

export type { ProcessInstance, ProcessLaunchMode, ProcessRole };

export interface CheckoutState {
  version: string;
  commit: string | null;
  packaged: boolean;
  remoteBehind: number | null;
}

export interface ProcessFreshnessEntry extends Omit<ProcessInstance, "id" | "copyId"> {
  /** The program that answers. */
  self: boolean;
  /** Runs different code than the program that started last, or than its own copy on disk. */
  stale: boolean;
  restartStep?: string;
}

export interface CodeFreshnessWarning {
  kind: "stale-process" | "version-mismatch" | "checkout-behind";
  role?: ProcessRole;
  pid?: number;
  message: string;
  restartStep?: string;
}

export interface CodeFreshnessReport {
  current: CheckoutState;
  /** Programs seen in the last 2 minutes plus the one that answers, in start order. */
  processes: ProcessFreshnessEntry[];
  /** How many programs have a recent row in the store. 0 also when the store cannot be read. */
  signsOfLife: number;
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
  /** Stands in for the hash of the folder this code was loaded from. */
  copyId?: string;
  getCheckoutState?: (opts?: { includeRemote?: boolean }) => CheckoutState;
  checkRemoteBehind?: () => number | null;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const REMOTE_CACHE_TTL_MS = 5 * 60 * 1000;

export const PROCESS_HEARTBEAT_MS = 30_000;
const SEEN_WINDOW_MS = 2 * 60 * 1000;
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;
/** A beat may hold the program up this long when the store is busy; then it is skipped. */
const HEARTBEAT_BUSY_TIMEOUT_MS = 50;

let cachedRemoteCheck: { checkedAt: number; behind: number | null } | null = null;

/**
 * What this process is, read once at its start. On `globalThis`, because a
 * Next.js build holds several copies of this module in one process, and each
 * would otherwise read the commit on disk at its own first use.
 */
interface CurrentProcess {
  record: ProcessInstance;
  heartbeat?: { beat: () => void; stop: () => void };
}
const CURRENT = Symbol.for("gigradar.current-process");
const shared = globalThis as { [CURRENT]?: CurrentProcess };

/** Test helper: forgets the current process, ends its heartbeat and clears the remote cache. */
export function resetCodeFreshnessCache(): void {
  cachedRemoteCheck = null;
  shared[CURRENT]?.heartbeat?.stop();
  delete shared[CURRENT];
}

/** Names the folder this code runs from without revealing it. */
function readCopyId(): string {
  let root = REPO_ROOT;
  try {
    root = realpathSync(REPO_ROOT);
  } catch {
    // A packaged server's build folder is not on this machine; its name still tells copies apart.
  }
  return createHash("sha256").update(root).digest("hex").slice(0, 12);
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

type CodeRef = Pick<ProcessInstance, "version" | "commit" | "packaged">;

function runsDifferentCode(a: CodeRef, b: CodeRef): boolean {
  if (a.packaged || b.packaged || !a.commit || !b.commit) return a.version !== b.version;
  return a.commit !== b.commit || a.version !== b.version;
}

/** Which program this is, so the owner can find its window. */
export function describeProcess(proc: Pick<ProcessInstance, "role" | "clientName" | "pid" | "startedAt">): string {
  const client = proc.clientName ? ` for "${proc.clientName}"` : "";
  return `${proc.role}${client} (pid ${proc.pid}, started ${proc.startedAt})`;
}

/**
 * Records what this process is and writes its row. The first call in a
 * process decides; later ones, also from another copy of this module, return
 * the same record. Starts no timer: see startProcessHeartbeat().
 */
export function registerCurrentProcess(role: ProcessRole, deps: CodeFreshnessDeps = {}): ProcessInstance {
  if (shared[CURRENT]) return shared[CURRENT].record;

  const env = deps.env ?? process.env;
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const checkout = deps.getCheckoutState
    ? deps.getCheckoutState({ includeRemote: false })
    : readCheckoutState({ includeRemote: false, env, now: deps.now });

  const record: ProcessInstance = {
    id: randomUUID(),
    role,
    copyId: deps.copyId ?? readCopyId(),
    version: checkout.version,
    commit: checkout.commit,
    startedAt: nowIso,
    launchMode: detectLaunchMode(env),
    packaged: checkout.packaged,
    pid: process.pid,
    clientName: null,
  };
  shared[CURRENT] = { record };
  try {
    writeProcessInstance(record, nowIso, { db: deps.db });
  } catch {
    // The store may be busy or missing; a later beat writes the row.
  }
  return record;
}

/**
 * Registers this process and shows every 30 seconds that it still runs, until
 * it ends. For real entry points only: it keeps a timer, signal handlers and a
 * store connection. None of them keeps the process alive.
 */
export function startProcessHeartbeat(role: ProcessRole): void {
  const record = registerCurrentProcess(role);
  const current = shared[CURRENT]!;
  if (current.heartbeat) return;

  // The same store as getDb(), but a busy one costs a beat, not 5 seconds.
  const dbPath = process.env.GIGRADAR_DB_PATH ?? getDefaultDbPath();
  let db: ReturnType<typeof openIsolatedDb> | undefined;
  const quietly = (use: (opts: Required<DbOption>) => void) => {
    try {
      if (!db) {
        db = openIsolatedDb(dbPath, HEARTBEAT_BUSY_TIMEOUT_MS);
        db.exec("PRAGMA synchronous = NORMAL"); // a beat need not survive a power cut, so do not wait for the disk
      }
      use({ db });
    } catch {
      // Skipped without a log line. The next beat tries again.
    }
  };
  const beat = () => quietly((opts) => writeProcessInstance(record, new Date().toISOString(), opts));
  const remove = () => quietly((opts) => removeProcessInstance(record.id, opts));

  // A handler switches off Node's default end, so end by the same signal again
  // when nothing else handles it. When something does (Next's graceful stop),
  // the end is up to that, and a beat puts the row back if it takes long.
  const onSignal = (signal: NodeJS.Signals) => {
    remove();
    process.off(signal, onSignal);
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    else process.on(signal, onSignal);
  };

  const timer = setInterval(beat, PROCESS_HEARTBEAT_MS);
  timer.unref();
  process.on("exit", remove);
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  current.heartbeat = {
    beat,
    stop: () => {
      clearInterval(timer);
      process.off("exit", remove);
      process.off("SIGTERM", onSignal);
      process.off("SIGINT", onSignal);
      db?.close();
    },
  };
  beat();
  quietly((opts) => pruneProcessInstances(new Date(Date.now() - FORGET_AFTER_MS).toISOString(), opts));
}

/** Keeps the MCP client's own name for itself: one line, no folder, at most 60 characters. */
export function setCurrentClientName(name: string | undefined): void {
  const current = shared[CURRENT];
  if (!current) return;
  const clean = (name ?? "")
    .replace(/\p{C}+/gu, " ")
    .replace(/(?:~|[A-Za-z]:)?[\\/](?:[^\\/]*[\\/])+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  current.record.clientName = [...clean].slice(0, 60).join("") || null;
  current.heartbeat?.beat();
}

/**
 * Judges every program seen in the last 2 minutes, and the one that answers.
 * The code that should run is that of the program that started last, in any
 * copy. A program runs different code when it differs from that, or when it
 * belongs to this copy and this copy on disk has moved since.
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

  let seen: ProcessInstance[] = [];
  try {
    seen = listProcessInstances(new Date((deps.now ?? Date.now)() - SEEN_WINDOW_MS).toISOString(), { db: deps.db });
  } catch {
    // Without the store only the answering program is known.
  }
  const self = shared[CURRENT]?.record;
  const running = (self ? [...seen.filter((proc) => proc.id !== self.id), self] : seen)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
  const intended = running.at(-1);
  const copyId = deps.copyId ?? readCopyId();
  const codeRef = (code: CodeRef) => formatCodeRef(code.version, code.commit, code.packaged);

  const warnings: CodeFreshnessWarning[] = [];
  let disagree = false;
  const processes = running.map((proc): ProcessFreshnessEntry => {
    const { id: _id, copyId: procCopyId, ...shown } = proc;
    const notIntended = runsDifferentCode(proc, intended!);
    const stale = notIntended || (procCopyId === copyId && runsDifferentCode(proc, current));
    disagree ||= notIntended;
    const entry = { ...shown, self: proc === self, stale };
    if (!stale) return entry;
    const restartStep = formatRestartStep(proc.role, proc.launchMode, platform);
    const other = notIntended ? `the program that started last (${codeRef(intended!)})` : `its own copy on disk (${codeRef(current)})`;
    warnings.push({
      kind: "stale-process",
      role: proc.role,
      pid: proc.pid,
      message: `Running ${describeProcess(proc)} is on different code (${codeRef(proc)}) than ${other}.`,
      restartStep,
    });
    return { ...entry, restartStep };
  });

  if (disagree) {
    const summary = running.map((proc) => `${describeProcess(proc)}=${codeRef(proc)}`).join(", ");
    warnings.push({
      kind: "version-mismatch",
      message: `Running processes disagree on code version (${summary}). Restart the ones on different code so they match.`,
    });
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
    signsOfLife: seen.length,
    warnings,
    hasWarnings: warnings.length > 0,
  };
}

/** Whether the program that answers runs different code, by the rules of evaluateCodeFreshness(). */
export function isCurrentProcessStale(deps: CodeFreshnessDeps = {}): boolean {
  return evaluateCodeFreshness({ ...deps, includeRemote: false }).processes.some((proc) => proc.self && proc.stale);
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
  const loaded = shared[CURRENT]?.record;
  if (loaded?.role !== role) return null;

  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const current = deps.getCheckoutState
    ? deps.getCheckoutState({ includeRemote: false })
    : readCheckoutState({ includeRemote: false, env, now: deps.now });

  if (!runsDifferentCode(loaded, current)) return null;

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
