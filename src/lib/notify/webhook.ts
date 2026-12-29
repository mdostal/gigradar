// Optional push path for error-severity issues (PANT-3099, story
// a-notify-webhook). The MCP entry disables desktop notifications
// (GIGRADAR_DISABLE_NOTIFICATIONS=1, src/lib/t3/plugin.ts), so a stuck flag
// raised there would otherwise reach the owner only in-band. This sink
// POSTs `{title, kind}` to a URL the owner keeps in an env var.
//
// Secret handling (CLAUDE.md "Secret handling"): config.json stores only
// the reference (`notify.webhookUrl: "env:VAR_NAME"`). It is read from the
// raw, unresolved document and resolved HERE, at send time, in the process
// that sends. The resolved URL is used for the fetch call and nothing else:
// it is never logged, returned, stored, or put in an error message -- not
// even its host. The one log line on failure holds a fixed string and, when
// there is one, the HTTP status code.
import { readRawConfig } from "../config/save.js";

export const WEBHOOK_REF_PATTERN = /^env:[A-Za-z_][A-Za-z0-9_]*$/;
export const WEBHOOK_TIMEOUT_MS = 5_000;

export interface IssueWebhookBody {
  title: string;
  kind: string | null;
}

export interface IssueWebhookDeps {
  /** The `env:VAR_NAME` reference. Omitted => read from config.json's raw `notify.webhookUrl`. `null` => no webhook. */
  reference?: string | null;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** The raw `notify.webhookUrl` reference, or null when unset or unreadable. Never resolves it. */
function readWebhookReference(): string | null {
  try {
    const notify = readRawConfig().notify;
    if (typeof notify !== "object" || notify === null) return null;
    const ref = (notify as { webhookUrl?: unknown }).webhookUrl;
    return typeof ref === "string" ? ref : null;
  } catch {
    return null;
  }
}

/**
 * POSTs `{title, kind}` to the URL named by the configured env reference.
 * Never throws and never takes longer than the timeout. Returns nothing,
 * so the resolved URL cannot reach a caller. An unset reference or unset
 * env var skips the POST silently.
 */
export async function sendIssueWebhook(body: IssueWebhookBody, deps: IssueWebhookDeps = {}): Promise<void> {
  const reference = deps.reference === undefined ? readWebhookReference() : deps.reference;
  if (!reference || !WEBHOOK_REF_PATTERN.test(reference)) return;
  const url = (deps.env ?? process.env)[reference.slice("env:".length)];
  if (!url) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
  let status: number | null = null;
  try {
    const response = await (deps.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: body.title, kind: body.kind }),
      signal: controller.signal,
    });
    if (response.ok) return;
    status = response.status;
  } catch {
    // The error object can carry the URL (fetch failures name it): never
    // log or rethrow it. Only the fixed line below is written.
  } finally {
    clearTimeout(timer);
  }
  console.warn(`gigradar notify: webhook POST failed (status ${status ?? "none"})`);
}
