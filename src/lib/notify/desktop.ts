// Best-effort native desktop notifications. deliver.ts is the only caller: it
// decides what is worth a popup. Zero dependencies: shells out to whatever
// tool the OS has (osascript or terminal-notifier on macOS, notify-send on
// Linux).
import { execFile } from "node:child_process";

/** The one thing to do about it: a button, or a click, that opens a dashboard page. */
export interface DesktopAction {
  label: string;
  url: string;
}

export interface DesktopNotification {
  title: string;
  body: string;
  action?: DesktopAction;
}

const MAX_FIELD_LENGTH = 200;

/**
 * Both `title` and `body` may contain untrusted, scraped content (a real
 * gig's title/company) — never trusted as anything but plain display text.
 * Collapses newlines to spaces (native notification APIs handle embedded
 * newlines inconsistently) and truncates to a sane length before it ever
 * reaches a platform-specific escaping function below.
 */
function sanitizeField(s: string): string {
  const collapsed = s.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_FIELD_LENGTH ? `${collapsed.slice(0, MAX_FIELD_LENGTH - 1)}…` : collapsed;
}

/** Escapes a string for safe interpolation into an AppleScript double-quoted string literal. */
function escapeAppleScriptString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function runOsascriptNotification(title: string, body: string): Promise<void> {
  return new Promise((resolve) => {
    const script = `display notification "${escapeAppleScriptString(body)}" with title "${escapeAppleScriptString(title)}"`;
    // execFile (never a shell) — argv-level separation, not string
    // concatenation, so the notification content can't break out into a
    // second shell command regardless of what a scraped gig title contains.
    execFile("osascript", ["-e", script], { timeout: 5_000 }, (err) => {
      if (err) console.warn(`gigradar notify: osascript notification failed: ${err.message}`);
      resolve();
    });
  });
}

function runNotifySend(title: string, body: string): Promise<void> {
  return new Promise((resolve) => {
    // Two separate argv entries, never a single interpolated string -- same
    // shell-injection-proof reasoning as the osascript path above. No
    // AppleScript-style string-literal escaping needed here since
    // notify-send takes title/body as plain positional arguments.
    execFile("notify-send", [title, body], { timeout: 5_000 }, (err) => {
      if (err) console.warn(`gigradar notify: notify-send notification failed: ${err.message}`);
      resolve();
    });
  });
}

/** How long a click on a Linux popup is listened for. */
const CLICK_WAIT_MS = 10 * 60_000;

/**
 * Linux popup whose button (or a click on it) opens `action.url`.
 * `notify-send --action` prints the chosen action and lives as long as the
 * popup, so this resolves once it has been started and never holds the
 * process open. A version without `--action` exits at once with an error;
 * the plain popup is sent instead.
 */
function runNotifySendWithAction(title: string, body: string, action: DesktopAction): Promise<void> {
  return new Promise((resolve) => {
    const started = setTimeout(resolve, 1_000);
    started.unref?.();
    const child = execFile("notify-send", [`--action=default=${action.label}`, `--action=open=${action.label}`, title, body],
      { timeout: CLICK_WAIT_MS }, (err, stdout) => {
        clearTimeout(started);
        if (err && !err.killed) { void runNotifySend(title, withAction(body, action)).then(resolve); return; }
        if (!err && /^(?:default|open)\b/m.test(String(stdout))) {
          execFile("xdg-open", [action.url], { timeout: 5_000 }, (e) => {
            if (e) console.warn(`gigradar notify: could not open the page: ${e.message}`);
          });
        }
        resolve();
      });
    child?.unref?.();
  });
}

/** macOS popup that opens `action.url` when clicked. Resolves false when `terminal-notifier` is missing or fails. */
function runTerminalNotifier(title: string, body: string, action: DesktopAction): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("terminal-notifier", ["-title", title, "-message", body, "-open", action.url], { timeout: 5_000 }, (err) => resolve(!err));
  });
}

/** Where a click can do nothing, the text says what to open. */
const withAction = (body: string, action: DesktopAction) => {
  const hint = ` In gigradar: ${action.label}.`;
  const room = MAX_FIELD_LENGTH - hint.length;
  return `${body.length > room ? `${body.slice(0, room - 1)}…` : body}${hint}`;
};

/**
 * PANT-2010: `GIGRADAR_DISABLE_NOTIFICATIONS=1` (or `true`) turns native
 * popups off for the whole process -- set by vitest.setup.ts for every test
 * run, and by headless hosts (a T3 plugin session) that surface
 * notifications their own way. Read per call, so a test can toggle it.
 */
export function desktopNotificationsDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const value = env.GIGRADAR_DISABLE_NOTIFICATIONS?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Fires one best-effort native desktop notification. NEVER throws and NEVER
 * lets a notification failure propagate — a missing/broken OS notification
 * tool, an unsupported platform, or a permissions issue always just logs a
 * warning and resolves. Callers (the scheduler) must be free to call this
 * without any try/catch of their own; a notification is a nicety, never
 * something that should be able to break a scan cycle.
 * `waitForClick: false` is for a short-lived process: a Linux button lives
 * only as long as the process that listens for it, so the text names the
 * action instead.
 */
export async function sendDesktopNotification(n: DesktopNotification, opts: { waitForClick?: boolean } = {}): Promise<void> {
  if (desktopNotificationsDisabled()) return;
  const title = sanitizeField(n.title);
  const body = sanitizeField(n.body);
  const action = n.action;
  try {
    if (process.platform === "darwin") {
      if (!action) await runOsascriptNotification(title, body);
      else if (!await runTerminalNotifier(title, withAction(body, action), action)) await runOsascriptNotification(title, withAction(body, action));
    } else if (process.platform === "linux") {
      if (!action) await runNotifySend(title, body);
      else if (opts.waitForClick === false) await runNotifySend(title, withAction(body, action));
      else await runNotifySendWithAction(title, body, action);
    } else {
      console.warn(`gigradar notify: desktop notifications aren't supported on platform "${process.platform}" — skipping.`);
    }
  } catch (e) {
    // Belt-and-braces: runOsascriptNotification()/runNotifySend() already
    // swallow their own errors via their Promise executor, so this branch
    // is unreachable in practice — kept because a caller must NEVER see
    // this function reject, under any circumstance.
    console.warn(`gigradar notify: unexpected notification error: ${e instanceof Error ? e.message : String(e)}`);
  }
}
