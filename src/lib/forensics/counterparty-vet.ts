// Counterparty Verification & Risk Scoring Engine (PANT-2895).
//
// Deterministic, fast, cacheable verification checks for inbound recruiter
// outreach, gig listings, and employers/agencies:
// - Ledger cross-match against `scam_incidents` and `repost_chains`
// - RDAP domain age & registrant country metadata (cached 7 days in SQLite)
// - Template / link-mismatch / virtual-bank-address signals
// - Inbound outreach heuristics (consumer email + unnamed exec/JD-bait,
//   coaching/CV-service JD-bait, multi-sender blast rings, 5.1.1 bounces)
//
// CORE DESIGN PRINCIPLE (Non-Blocking by Default):
// Scam alerts are advisory visual warnings by default (`mode: "warn"`).
// They NEVER prevent viewing, replying, drafting, or applying unless the user
// explicitly opts in via `config.scamAlerts.mode = "block-confirmed"` or an
// explicit per-domain/entity `blocked` disposition.
import type { DatabaseSync } from "node:sqlite";
import { canonicalCompanyKey } from "../apply/dedupe.js";
import { getDb } from "../store/db.js";
import {
  ensureMarketForensicsSchema,
  recordScamIncident,
  type ScamCategory,
  type ScamSourceChannel,
} from "../store/market-forensics.js";
import type {
  Config,
  CounterpartyDisposition,
  CounterpartySignal,
  CounterpartyVerdict,
  CounterpartyVerification,
  ScamAlertSummary,
} from "../types.js";
import type { DbOption } from "../store/gigs.js";

import {
  CONSUMER_EMAIL_DOMAINS, RDAP_CACHE_TTL_MS, normalizeDomain,
  resolveScamAlertsConfig, runDeterministicChecks, scoreSignals,
  fetchRdapMetadata as fetchCoreRdapMetadata,
  type RdapMetadata, type RdapFetcher, type ResolvedScamAlertsConfig,
  type VerifyCounterpartyInput, type KnownScamIncident,
} from "../counterparty-core/index.js";
export {
  CONSUMER_EMAIL_DOMAINS, RDAP_CACHE_TTL_MS, normalizeDomain, isConsumerEmailDomain,
  resolveScamAlertsConfig,
  type RdapMetadata, type RdapFetcher, type ResolvedScamAlertsConfig,
  type VerifyCounterpartyInput,
} from "../counterparty-core/index.js";

// Preserve the application's offline switch outside the reusable library.
export async function fetchRdapMetadata(domain: string, timeoutMs = 4000): Promise<RdapMetadata | null> {
  if (process.env.GIGRADAR_DISABLE_RESEARCH_FETCH) return null;
  return fetchCoreRdapMetadata(domain, timeoutMs);
}

export function counterpartyEntityKey(
  domain?: string | null,
  entityName?: string | null,
): string | null {
  const normDomain = normalizeDomain(domain);
  if (normDomain && !CONSUMER_EMAIL_DOMAINS.has(normDomain)) {
    return `domain:${normDomain}`;
  }
  const normEntity = canonicalCompanyKey(entityName);
  if (normEntity) {
    return `entity:${normEntity}`;
  }
  if (normDomain) {
    return `domain:${normDomain}`;
  }
  return null;
}

// --- SQLite Persistence -----------------------------------------------------

interface VerificationRow {
  entity_key: string;
  domain: string | null;
  entity_name: string | null;
  verdict: CounterpartyVerdict;
  risk_score: number;
  signals_json: string;
  rdap_created_at: string | null;
  rdap_country: string | null;
  checked_at: string;
  user_disposition: CounterpartyDisposition | null;
  disposition_note: string | null;
  updated_at: string;
}

function mapVerificationRow(r: VerificationRow): CounterpartyVerification {
  let signals: CounterpartySignal[] = [];
  try {
    const parsed = JSON.parse(r.signals_json);
    if (Array.isArray(parsed)) signals = parsed as CounterpartySignal[];
  } catch {
    signals = [];
  }
  return {
    key: r.entity_key,
    domain: r.domain,
    entityName: r.entity_name,
    verdict: r.verdict,
    riskScore: r.risk_score,
    signals,
    rdapCreatedAt: r.rdap_created_at,
    rdapCountry: r.rdap_country,
    checkedAt: r.checked_at,
    userDisposition: r.user_disposition,
    dispositionNote: r.disposition_note,
    updatedAt: r.updated_at,
  };
}

export function toScamAlertSummary(v: CounterpartyVerification): ScamAlertSummary {
  return {
    key: v.key,
    domain: v.domain,
    entityName: v.entityName,
    verdict: v.verdict,
    riskScore: v.riskScore,
    signals: v.signals,
    rdapCreatedAt: v.rdapCreatedAt,
    rdapCountry: v.rdapCountry,
    userDisposition: v.userDisposition,
    dispositionNote: v.dispositionNote,
    checkedAt: v.checkedAt,
  };
}

function dbOf(opts?: DbOption): DatabaseSync {
  const db = opts?.db ?? getDb();
  ensureMarketForensicsSchema(db);
  return db;
}

export function getCounterpartyVerification(
  keyOrDomain: string,
  opts?: DbOption,
): CounterpartyVerification | null {
  const db = dbOf(opts);
  const trimmed = keyOrDomain.trim();
  if (!trimmed) return null;

  const direct = db
    .prepare(`SELECT * FROM counterparty_verifications WHERE entity_key = ?`)
    .get(trimmed) as VerificationRow | undefined;
  if (direct) return mapVerificationRow(direct);

  const normDomain = normalizeDomain(trimmed);
  if (normDomain) {
    const byDomain = db
      .prepare(`SELECT * FROM counterparty_verifications WHERE domain = ? OR entity_key = ? LIMIT 1`)
      .get(normDomain, `domain:${normDomain}`) as VerificationRow | undefined;
    if (byDomain) return mapVerificationRow(byDomain);
  }

  const normEntity = canonicalCompanyKey(trimmed);
  if (normEntity) {
    const byEntity = db
      .prepare(`SELECT * FROM counterparty_verifications WHERE entity_key = ? LIMIT 1`)
      .get(`entity:${normEntity}`) as VerificationRow | undefined;
    if (byEntity) return mapVerificationRow(byEntity);
  }

  return null;
}

export function getCounterpartyVerificationForGig(
  gig: { company?: string | null; url?: string | null; applyUrl?: string | null },
  opts?: DbOption,
): CounterpartyVerification | null {
  for (const candidate of [gig.applyUrl, gig.url, gig.company]) {
    if (!candidate) continue;
    const found = getCounterpartyVerification(candidate, opts);
    if (found) return found;
  }
  return null;
}

export function listCounterpartyVerifications(
  filter: { verdict?: CounterpartyVerdict; disposition?: CounterpartyDisposition; limit?: number } = {},
  opts?: DbOption,
): CounterpartyVerification[] {
  const db = dbOf(opts);
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (filter.verdict) {
    where.push("verdict = ?");
    params.push(filter.verdict);
  }
  if (filter.disposition) {
    where.push("user_disposition = ?");
    params.push(filter.disposition);
  }
  const sql = `
    SELECT * FROM counterparty_verifications
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY risk_score DESC, updated_at DESC
    LIMIT ?
  `;
  params.push(filter.limit ?? 100);
  const rows = db.prepare(sql).all(...params) as unknown as VerificationRow[];
  return rows.map(mapVerificationRow);
}

export function saveCounterpartyVerification(
  record: CounterpartyVerification,
  opts?: DbOption,
): CounterpartyVerification {
  const db = dbOf(opts);
  const existing = db
    .prepare(`SELECT user_disposition, disposition_note FROM counterparty_verifications WHERE entity_key = ?`)
    .get(record.key) as { user_disposition: CounterpartyDisposition | null; disposition_note: string | null } | undefined;

  const userDisposition = record.userDisposition ?? existing?.user_disposition ?? null;
  const dispositionNote = record.dispositionNote ?? existing?.disposition_note ?? null;

  db.prepare(`
    INSERT INTO counterparty_verifications (
      entity_key, domain, entity_name, verdict, risk_score, signals_json,
      rdap_created_at, rdap_country, checked_at, user_disposition, disposition_note, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_key) DO UPDATE SET
      domain = COALESCE(excluded.domain, counterparty_verifications.domain),
      entity_name = COALESCE(excluded.entity_name, counterparty_verifications.entity_name),
      verdict = excluded.verdict,
      risk_score = excluded.risk_score,
      signals_json = excluded.signals_json,
      rdap_created_at = COALESCE(excluded.rdap_created_at, counterparty_verifications.rdap_created_at),
      rdap_country = COALESCE(excluded.rdap_country, counterparty_verifications.rdap_country),
      checked_at = excluded.checked_at,
      user_disposition = excluded.user_disposition,
      disposition_note = excluded.disposition_note,
      updated_at = excluded.updated_at
  `).run(
    record.key,
    record.domain,
    record.entityName,
    record.verdict,
    record.riskScore,
    JSON.stringify(record.signals),
    record.rdapCreatedAt,
    record.rdapCountry,
    record.checkedAt,
    userDisposition,
    dispositionNote,
    record.updatedAt,
  );

  return getCounterpartyVerification(record.key, { db })!;
}

export type DispositionAction = "dismissed" | "blocked" | "clear" | "record_scam";

export interface SetDispositionOptions extends DbOption {
  note?: string | null;
  entityName?: string | null;
  domain?: string | null;
  category?: ScamCategory;
  summary?: string;
  evidenceExcerpt?: string | null;
  url?: string | null;
  sourceChannel?: ScamSourceChannel;
  now?: string;
}

export function setCounterpartyDisposition(
  keyOrDomain: string,
  action: DispositionAction,
  opts: SetDispositionOptions = {},
): { verification: CounterpartyVerification; incidentId?: string } {
  const db = dbOf(opts);
  const nowIso = opts.now ?? new Date().toISOString();
  const existing = getCounterpartyVerification(keyOrDomain, { db });

  const normDomain = normalizeDomain(opts.domain ?? existing?.domain ?? keyOrDomain);
  const entityName = opts.entityName?.trim() || existing?.entityName || normDomain || keyOrDomain.trim();
  const key = existing?.key ?? counterpartyEntityKey(normDomain, entityName) ?? keyOrDomain.trim();

  let incidentId: string | undefined;
  let nextDisposition: CounterpartyDisposition | null = existing?.userDisposition ?? null;
  let nextVerdict: CounterpartyVerdict = existing?.verdict ?? "unknown";
  let nextScore = existing?.riskScore ?? 0;

  if (action === "dismissed") {
    nextDisposition = "dismissed";
  } else if (action === "blocked") {
    nextDisposition = "blocked";
  } else if (action === "clear") {
    nextDisposition = null;
  } else if (action === "record_scam") {
    const signalsText = existing?.signals.map((s) => `${s.label}: ${s.detail}`).join("; ") || "";
    const summary = opts.summary?.trim() || `User-confirmed scam alert for ${entityName}`;
    const evidenceExcerpt =
      opts.evidenceExcerpt?.trim() ||
      opts.note?.trim() ||
      signalsText ||
      `Marked as scam by owner for ${normDomain ?? entityName}`;
    const incident = recordScamIncident(
      {
        category: opts.category ?? "impersonation",
        entityName,
        senderDomain: normDomain,
        url: opts.url ?? null,
        summary,
        evidenceExcerpt,
        sourceChannel: opts.sourceChannel ?? "manual",
        verified: true,
      },
      { db, now: nowIso },
    );
    incidentId = incident.id;
    nextVerdict = "high_risk";
    nextScore = Math.max(nextScore, 90);
  }

  const note = action === "clear" ? null : (opts.note?.trim() ?? existing?.dispositionNote ?? null);

  db.prepare(`
    INSERT INTO counterparty_verifications (
      entity_key, domain, entity_name, verdict, risk_score, signals_json,
      rdap_created_at, rdap_country, checked_at, user_disposition, disposition_note, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_key) DO UPDATE SET
      domain = COALESCE(excluded.domain, counterparty_verifications.domain),
      entity_name = COALESCE(excluded.entity_name, counterparty_verifications.entity_name),
      verdict = excluded.verdict,
      risk_score = excluded.risk_score,
      user_disposition = excluded.user_disposition,
      disposition_note = excluded.disposition_note,
      updated_at = excluded.updated_at
  `).run(
    key,
    normDomain,
    entityName,
    nextVerdict,
    nextScore,
    JSON.stringify(existing?.signals ?? []),
    existing?.rdapCreatedAt ?? null,
    existing?.rdapCountry ?? null,
    existing?.checkedAt ?? nowIso,
    nextDisposition,
    note,
    nowIso,
  );

  return {
    verification: getCounterpartyVerification(key, { db })!,
    ...(incidentId ? { incidentId } : {}),
  };
}

// --- Core Verification Engine -----------------------------------------------

export interface VerifyCounterpartyOptions extends DbOption {
  config?: Pick<Config, "scamAlerts">;
  now?: string;
  fetchRdap?: RdapFetcher;
  /** Skip RDAP network lookup (useful for fast synchronous inbox sweeps when only cached RDAP is desired). */
  cacheOnly?: boolean;
}

function runStoredChecks(input: VerifyCounterpartyInput, rdap: RdapMetadata | null, cfg: ResolvedScamAlertsConfig, db: DatabaseSync, nowMs: number) {
  const normDomain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  const entityName = input.entityName?.trim() || null;
  const normEntity = canonicalCompanyKey(entityName);
  let incidents: KnownScamIncident[] = [];
  if (normDomain || normEntity) {
    const incidentRows = db
      .prepare(
        `SELECT id, category, entity_name, sender_domain, summary, verified
         FROM scam_incidents
         WHERE (sender_domain IS NOT NULL AND LOWER(sender_domain) = ?)
            OR (? IS NOT NULL AND LOWER(entity_name) = ?)
         ORDER BY verified DESC, occurred_at DESC
         LIMIT 5`,
      )
      .all(
        normDomain ?? "",
        entityName ? entityName.toLowerCase() : null,
        entityName ? entityName.toLowerCase() : "",
      ) as unknown as KnownScamIncident[];
    incidents = incidentRows;
  }
  let distinctSenders = input.distinctSendersOnDomain ?? 0;
  if (normDomain && !CONSUMER_EMAIL_DOMAINS.has(normDomain) && distinctSenders < 2) {
    try {
      const row = db
        .prepare(
          `SELECT COUNT(DISTINCT LOWER(sender)) AS cnt
           FROM inbox_followups
           WHERE LOWER(sender_domain) = ? AND sender IS NOT NULL AND TRIM(sender) <> ''`,
        )
        .get(normDomain) as { cnt: number } | undefined;
      distinctSenders = Math.max(distinctSenders, row?.cnt ?? 0);
    } catch {
      // inbox_followups might not exist in minimal unit-test schemas
    }
  }
  return runDeterministicChecks({ ...input, distinctSendersOnDomain: distinctSenders }, rdap, cfg, incidents, nowMs);
}

export async function verifyCounterparty(
  input: VerifyCounterpartyInput,
  opts: VerifyCounterpartyOptions = {},
): Promise<CounterpartyVerification> {
  const db = dbOf(opts);
  const cfg = resolveScamAlertsConfig(opts.config);
  const nowIso = opts.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  const normDomain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  const entityName = input.entityName?.trim() || normDomain || null;
  const key = counterpartyEntityKey(normDomain, entityName) ?? `domain:${normDomain ?? "unknown"}`;

  const existing = getCounterpartyVerification(key, { db });

  // Use cached RDAP if checked within 7 days and not forceRefresh
  let rdap: RdapMetadata | null = null;
  const cacheFresh =
    existing &&
    !input.forceRefresh &&
    Number.isFinite(Date.parse(existing.checkedAt)) &&
    nowMs - Date.parse(existing.checkedAt) < RDAP_CACHE_TTL_MS;

  if (cacheFresh && (existing.rdapCreatedAt || existing.rdapCountry)) {
    rdap = {
      domain: normDomain ?? existing.domain ?? "",
      createdAt: existing.rdapCreatedAt,
      country: existing.rdapCountry,
      registrar: null,
    };
  } else if (cfg.rdapEnabled && !opts.cacheOnly && normDomain && !CONSUMER_EMAIL_DOMAINS.has(normDomain)) {
    const fetcher = opts.fetchRdap ?? fetchRdapMetadata;
    try {
      rdap = await fetcher(normDomain, cfg.rdapTimeoutMs);
    } catch {
      rdap = null;
    }
  }

  const signals = runStoredChecks(input, rdap, cfg, db, nowMs);
  const hasVerifiedRdap = Boolean(rdap?.createdAt);
  const { riskScore, verdict } = scoreSignals(signals, hasVerifiedRdap);

  const record: CounterpartyVerification = {
    key,
    domain: normDomain ?? existing?.domain ?? null,
    entityName: entityName ?? existing?.entityName ?? null,
    verdict,
    riskScore,
    signals,
    rdapCreatedAt: rdap?.createdAt ?? existing?.rdapCreatedAt ?? null,
    rdapCountry: rdap?.country ?? existing?.rdapCountry ?? null,
    checkedAt: nowIso,
    userDisposition: existing?.userDisposition ?? null,
    dispositionNote: existing?.dispositionNote ?? null,
    updatedAt: nowIso,
  };

  return saveCounterpartyVerification(record, { db });
}

/**
 * Synchronous lightweight check for hot paths (inbox sweep, check_submit):
 * runs all deterministic checks using cached RDAP + ledger + message heuristics
 * without blocking on network I/O.
 */
export function verifyCounterpartySync(
  input: VerifyCounterpartyInput,
  opts: Omit<VerifyCounterpartyOptions, "fetchRdap" | "cacheOnly"> = {},
): CounterpartyVerification {
  const db = dbOf(opts);
  const cfg = resolveScamAlertsConfig(opts.config);
  const nowIso = opts.now ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);

  const normDomain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  const entityName = input.entityName?.trim() || normDomain || null;
  const key = counterpartyEntityKey(normDomain, entityName) ?? `domain:${normDomain ?? "unknown"}`;

  const existing = getCounterpartyVerification(key, { db });
  const rdap: RdapMetadata | null =
    existing && (existing.rdapCreatedAt || existing.rdapCountry)
      ? {
          domain: normDomain ?? existing.domain ?? "",
          createdAt: existing.rdapCreatedAt,
          country: existing.rdapCountry,
          registrar: null,
        }
      : null;

  const signals = runStoredChecks(input, rdap, cfg, db, nowMs);
  const hasVerifiedRdap = Boolean(rdap?.createdAt);
  const { riskScore, verdict } = scoreSignals(signals, hasVerifiedRdap);

  const record: CounterpartyVerification = {
    key,
    domain: normDomain ?? existing?.domain ?? null,
    entityName: entityName ?? existing?.entityName ?? null,
    verdict,
    riskScore,
    signals,
    rdapCreatedAt: rdap?.createdAt ?? existing?.rdapCreatedAt ?? null,
    rdapCountry: rdap?.country ?? existing?.rdapCountry ?? null,
    checkedAt: existing?.checkedAt ?? nowIso,
    userDisposition: existing?.userDisposition ?? null,
    dispositionNote: existing?.dispositionNote ?? null,
    updatedAt: nowIso,
  };

  return saveCounterpartyVerification(record, { db });
}

// --- Non-Blocking Gate Evaluation -------------------------------------------

export interface ScamAlertGateResult {
  blocked: boolean;
  reason?: string;
  warning: ScamAlertSummary | null;
}

/**
 * Evaluates whether a counterparty verification should emit a warning or block.
 * Non-blocking by default (`mode: "warn"`): ONLY blocks when:
 * - The user explicitly set `userDisposition = "blocked"` for this entity/domain, OR
 * - `config.scamAlerts.mode === "block-confirmed"` AND `verdict === "high_risk"` (and not dismissed).
 */
export function evaluateScamAlertGate(
  verification: CounterpartyVerification | null,
  config?: Pick<Config, "scamAlerts">,
): ScamAlertGateResult {
  const cfg = resolveScamAlertsConfig(config);
  if (!cfg.enabled || !verification) {
    return { blocked: false, warning: null };
  }
  if (verification.userDisposition === "dismissed") {
    return { blocked: false, warning: null };
  }
  const summary = toScamAlertSummary(verification);
  if (verification.userDisposition === "blocked") {
    return {
      blocked: true,
      reason: `Counterparty "${verification.entityName ?? verification.domain ?? verification.key}" is blocked by user disposition.`,
      warning: summary,
    };
  }
  if (cfg.mode === "block-confirmed" && verification.verdict === "high_risk") {
    return {
      blocked: true,
      reason: `Counterparty "${verification.entityName ?? verification.domain ?? verification.key}" flagged high_risk (score ${verification.riskScore}) under scamAlerts.mode="block-confirmed".`,
      warning: summary,
    };
  }
  if (verification.verdict === "high_risk" || verification.verdict === "caution") {
    return { blocked: false, warning: summary };
  }
  return { blocked: false, warning: null };
}
