/**
 * Hands pending urgent alerts to Cardea, which texts the owner (PANT-4904).
 * The one place an urgent alert leaves gigradar; it lives outside
 * src/lib/cardea on purpose, which stays receive-only. When Cardea cannot be
 * reached, or no route is set, the alert stays pending, the reason is kept,
 * and an issue shows it in GigRadar; the next run tries again. The token is
 * read at the moment of sending and never logged, stored or returned.
 */
import type { DatabaseSync } from "node:sqlite";
import { readEnvVar } from "../config/env-store.js";
import { listIssues, persistIssue, resolveIssue } from "../notify/issues.js";
import { getDb } from "../store/db.js";
import { dueUrgentAlerts, holdUrgentAlert, markUrgentAlertFailed, markUrgentAlertSent, type UrgentAlert } from "../store/urgent-alerts.js";
import { nextOpening } from "./rules.js";
import type { UrgentSettings } from "./settings.js";

/** Same major = compatible. The shape Cardea is asked to take; see docs/urgent-events.md. */
export const URGENT_ALERT_CONTRACT_VERSION = "1.0";
const TIMEOUT_MS = 10_000;

export interface DeliverOptions {
  db?: DatabaseSync;
  now?: string;
  fetchImpl?: typeof fetch;
  readVar?: (name: string) => string | undefined;
}

export interface DeliveryReport {
  sent: number[];
  /** Still pending, with why (never the token). */
  failed: { id: number; error: string }[];
  /** Moved to the next opening of the owner's hours. */
  held: number[];
}

export const urgentIssueKey = (id: number) => `urgent-alert:${id}`;

export function urgentAlertPayload(alert: UrgentAlert) {
  return {
    contractVersion: URGENT_ALERT_CONTRACT_VERSION,
    alertId: `gigradar-urgent:${alert.id}`,
    kind: alert.kind,
    text: alert.text,
    decidedAt: alert.decidedAt,
    ...(alert.gigKey ? { gigKey: alert.gigKey } : {}),
  };
}

function tokenFor(settings: UrgentSettings, readVar: (name: string) => string | undefined): string | undefined | null {
  if (!settings.send?.token) return undefined;
  const name = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(settings.send.token)?.[1];
  // null: a token is configured but cannot be read, so nothing is sent without it.
  return name ? readVar(name) || null : null;
}

function stillPending(alert: UrgentAlert, error: string, opts: { db: DatabaseSync; now: string }): void {
  markUrgentAlertFailed(alert.id, error, { db: opts.db });
  persistIssue({
    dedupeKey: urgentIssueKey(alert.id), severity: "error", source: "urgent", title: "Urgent text not sent yet",
    message: `${alert.text ?? alert.kind ?? "An urgent alert"} It is still pending (${error}) and is tried again on the next run.`,
    context: { kind: "urgent-alert", alertId: alert.id },
  }, opts);
}

function closeIssue(id: number, db: DatabaseSync): void {
  for (const issue of listIssues({ open: true }, { db })) if (issue.dedupeKey === urgentIssueKey(id)) resolveIssue(issue.id, { db });
}

let running: Promise<DeliveryReport> | undefined;

/** Sends every pending alert whose time has come. One run at a time in this process, so no alert goes out twice. */
export function deliverUrgentAlerts(settings: UrgentSettings, options: DeliverOptions = {}): Promise<DeliveryReport> {
  const previous = running ?? Promise.resolve(undefined);
  const next = previous.catch(() => undefined).then(() => deliver(settings, options));
  running = next.finally(() => { if (running === next) running = undefined; });
  return next;
}

async function deliver(settings: UrgentSettings, options: DeliverOptions): Promise<DeliveryReport> {
  const opts = { db: options.db ?? getDb(), now: options.now ?? new Date().toISOString() };
  const report: DeliveryReport = { sent: [], failed: [], held: [] };
  if (!settings.enabled) return report;
  const due = dueUrgentAlerts(opts.now, { db: opts.db });
  if (!due.length) return report;
  const opening = nextOpening(opts.now, settings.hours, settings.timeZone);
  if (opening !== opts.now) {
    for (const alert of due) holdUrgentAlert(alert.id, opening, { db: opts.db });
    report.held.push(...due.map((a) => a.id));
    return report;
  }
  const fail = (alert: UrgentAlert, error: string) => {
    stillPending(alert, error, opts);
    report.failed.push({ id: alert.id, error });
  };
  const route = settings.send?.url;
  const token = tokenFor(settings, options.readVar ?? ((name) => readEnvVar(name) ?? process.env[name]));
  for (const alert of due) {
    if (!route) { fail(alert, "no route to Cardea yet: set urgentAlerts.send.url"); continue; }
    if (token === null) { fail(alert, "urgentAlerts.send.token names a variable that is not set"); continue; }
    try {
      const response = await (options.fetchImpl ?? fetch)(route, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `gigradar-urgent:${alert.id}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(urgentAlertPayload(alert)),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) { fail(alert, `Cardea answered HTTP ${response.status}`); continue; }
    } catch (e) {
      fail(alert, `Cardea unreachable (${e instanceof Error ? e.name : "error"})`);
      continue;
    }
    if (markUrgentAlertSent(alert.id, opts.now, { db: opts.db })) report.sent.push(alert.id);
    closeIssue(alert.id, opts.db);
  }
  return report;
}
