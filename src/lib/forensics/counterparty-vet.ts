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
  ScamAlertsConfig,
  ScamAlertSummary,
} from "../types.js";
import type { DbOption } from "../store/gigs.js";

const DAY_MS = 86_400_000;
export const RDAP_CACHE_TTL_MS = 7 * DAY_MS;

export type ResolvedScamAlertsConfig = Required<ScamAlertsConfig>;

export function resolveScamAlertsConfig(
  config?: Pick<Config, "scamAlerts">,
): ResolvedScamAlertsConfig {
  const raw = config?.scamAlerts ?? {};
  return {
    enabled: raw.enabled ?? true,
    mode: raw.mode ?? "warn",
    rdapEnabled: raw.rdapEnabled ?? true,
    rdapTimeoutMs: raw.rdapTimeoutMs ?? 4000,
    youngDomainDays: raw.youngDomainDays ?? 180,
    highRiskDomainDays: raw.highRiskDomainDays ?? 90,
  };
}

// --- Domain & Key Normalization ---------------------------------------------

export const CONSUMER_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "ymail.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
]);

export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  let raw = input.trim().toLowerCase();
  if (!raw) return null;

  // Handle "Name <user@domain.com>" or bare email
  const angleMatch = raw.match(/<([^>]+)>/);
  if (angleMatch) raw = angleMatch[1]!.trim();
  const atIdx = raw.lastIndexOf("@");
  if (atIdx !== -1) {
    raw = raw.slice(atIdx + 1).trim();
  }

  // Handle URL
  if (/^https?:\/\//i.test(raw)) {
    try {
      raw = new URL(raw).hostname.toLowerCase();
    } catch {
      return null;
    }
  } else {
    // Strip path/query/port if someone passed "example.com/foo"
    raw = raw.split(/[/?#:\s]/)[0] ?? "";
  }

  raw = raw.replace(/^www\./, "").replace(/\.$/, "");
  if (!raw || !raw.includes(".") || !/^[a-z0-9.-]+$/.test(raw)) return null;
  return raw;
}

export function isConsumerEmailDomain(domain: string | null | undefined): boolean {
  const norm = normalizeDomain(domain);
  return norm !== null && CONSUMER_EMAIL_DOMAINS.has(norm);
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

// --- RDAP Lookup ------------------------------------------------------------

export interface RdapMetadata {
  domain: string;
  createdAt: string | null;
  country: string | null;
  registrar: string | null;
}

export type RdapFetcher = (
  domain: string,
  timeoutMs: number,
) => Promise<RdapMetadata | null>;

function extractRdapCountry(data: Record<string, unknown>): string | null {
  const entities = Array.isArray(data.entities) ? data.entities : [];
  for (const entity of entities) {
    if (!entity || typeof entity !== "object") continue;
    const rec = entity as Record<string, unknown>;
    const roles = Array.isArray(rec.roles) ? rec.roles.map((r) => String(r).toLowerCase()) : [];
    const isRegistrant = roles.includes("registrant");
    const vcard = Array.isArray(rec.vcardArray) && Array.isArray(rec.vcardArray[1])
      ? (rec.vcardArray[1] as unknown[])
      : [];
    for (const item of vcard) {
      if (!Array.isArray(item) || item.length < 4) continue;
      if (String(item[0]).toLowerCase() === "adr") {
        const params = item[1] && typeof item[1] === "object" ? (item[1] as Record<string, unknown>) : {};
        const val = item[3];
        if (Array.isArray(val) && val.length >= 7 && typeof val[6] === "string" && val[6].trim()) {
          const country = val[6].trim().toUpperCase();
          if (isRegistrant || country.length === 2) return country;
        }
        if (typeof params.cc === "string" && params.cc.trim()) {
          return params.cc.trim().toUpperCase();
        }
      }
    }
  }
  return null;
}

function extractRdapCreatedAt(data: Record<string, unknown>): string | null {
  const events = Array.isArray(data.events) ? data.events : [];
  for (const ev of events) {
    if (!ev || typeof ev !== "object") continue;
    const rec = ev as Record<string, unknown>;
    if (String(rec.eventAction ?? "").toLowerCase() === "registration" && typeof rec.eventDate === "string") {
      const ms = Date.parse(rec.eventDate);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  }
  return null;
}

async function queryRdapUrl(url: string, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/rdap+json, application/json" },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as unknown;
    return json && typeof json === "object" ? (json as Record<string, unknown>) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchRdapMetadata(
  domain: string,
  timeoutMs = 4000,
): Promise<RdapMetadata | null> {
  const norm = normalizeDomain(domain);
  if (!norm || CONSUMER_EMAIL_DOMAINS.has(norm)) return null;
  if (process.env.GIGRADAR_DISABLE_RESEARCH_FETCH) return null;

  const urls = [`https://rdap.org/domain/${encodeURIComponent(norm)}`];
  if (norm.endsWith(".com")) {
    urls.push(`https://rdap.verisign.com/com/v1/domain/${encodeURIComponent(norm)}`);
  }

  for (const url of urls) {
    const data = await queryRdapUrl(url, timeoutMs);
    if (!data) continue;
    return {
      domain: norm,
      createdAt: extractRdapCreatedAt(data),
      country: extractRdapCountry(data),
      registrar: null,
    };
  }
  return null;
}

// --- Deterministic Forensic Signal Detectors --------------------------------

const THROWAWAY_HOST_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\b[a-z0-9-]+\.lovable\.app\b/i, "Lovable AI app host (*.lovable.app)"],
  [/\/__l5e\/assets-v1\//i, "Lovable template asset path (/__l5e/assets-v1/)"],
  [/\bcontinue with lovable\b/i, "Exposed Lovable auth prompt (\"Continue with Lovable\")"],
  [/\b[a-z0-9-]+\.wixsite\.com\b/i, "Free Wix template host (*.wixsite.com)"],
  [/\b[a-z0-9-]+\.netlify\.app\b/i, "Throwaway Netlify subdomain (*.netlify.app)"],
];

const VIRTUAL_BANK_ADDRESS_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/1801\s+main\s+st\.?,?\s*(?:suite\s+\w+,?\s*)?kansas\s+city,?\s*mo\s*64108/i, "Lead Bank HQ (1801 Main St., Kansas City, MO 64108)"],
  [/1801\s+main\s+st\.?[\s\S]{0,40}kansas\s+city/i, "Lead Bank HQ (1801 Main St., Kansas City, MO)"],
  [/548\s+market\s+st\.?,?\s*san\s+francisco,?\s*ca\s*94104/i, "Virtual mailroom address (548 Market St., San Francisco, CA 94104)"],
];

const US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "FL", "GA",
  "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD",
  "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ",
  "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC",
  "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "DC",
]);

const AREA_CODE_TO_STATE: Record<string, string> = {
  "212": "NY", "646": "NY", "917": "NY", "718": "NY",
  "423": "TN", "615": "TN", "901": "TN",
  "816": "MO", "314": "MO",
  "402": "NE", "531": "NE",
  "415": "CA", "310": "CA", "650": "CA",
  "312": "IL", "512": "TX", "214": "TX", "713": "TX",
  "305": "FL", "404": "GA", "617": "MA", "206": "WA",
};

const EXPECTED_US_COUNTRIES = new Set(["US", "USA", "UNITED STATES", "UNITED STATES OF AMERICA"]);

const CLAIMED_ESTABLISHED_YEAR = /\b(?:established|est\.?|founded|since)\s+(?:in\s+)?(19\d{2}|20[0-2]\d)\b/i;
const CLAIMED_DECADES = /\b(?:(two|three|four|2|3|4)\s+decades|(?:over\s+|more\s+than\s+)?(\d{1,2})\+?\s+years?\s+(?:of\s+)?(?:experience|in\s+business|recruiting|executive\s+search|placing))\b/i;

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5,
};

const EXEC_MANDATE_RE = /\b(?:interim|fractional|acting|chief\s+technology|cto|cfo|cio|ciso|coo|vp\s+of\s+engineering|executive)\b.{0,80}\b(?:mandate|role|search|opportunity|engagement|position|cto|cfo|cio|ciso)\b/i;
const JD_BAIT_RE = /\b(?:(?:let\s+me\s+know|tell\s+me|reply|respond).{0,60}(?:share|send)\s+(?:the\s+|you\s+the\s+)?(?:full\s+brief|jd|job\s+description)|reply\s+to\s+receive\s+the\s+(?:job\s+description|jd|full\s+brief)|happy\s+to\s+share\s+the\s+(?:jd|job\s+description|full\s+brief))\b/i;
const COACHING_SIGNATURE_RE = /\b(?:career\s+strategist|career\s+coach(?:ing)?|executive\s+coach(?:ing)?|resume\s+writ(?:er|ing)|cv\s+writ(?:er|ing)|interview\s+coach(?:ing)?|job\s+search\s+coach)\b/i;
const BOUNCE_511_RE = /\b(?:5\.1\.1|550\s+5\.1\.1|address\s+not\s+found|user\s+unknown|mailbox\s+unavailable|recipient\s+address\s+rejected)\b/i;

function detectLinkDomainMismatches(text: string, html?: string | null): Array<{ displayed: string; target: string }> {
  const mismatches: Array<{ displayed: string; target: string }> = [];
  const seen = new Set<string>();

  const checkPair = (displayText: string, href: string) => {
    const displayedDomain = normalizeDomain(displayText);
    const targetDomain = normalizeDomain(href);
    if (!displayedDomain || !targetDomain) return;
    if (displayedDomain === targetDomain) return;
    if (targetDomain.endsWith(`.${displayedDomain}`) || displayedDomain.endsWith(`.${targetDomain}`)) return;
    const pairKey = `${displayedDomain}->${targetDomain}`;
    if (seen.has(pairKey)) return;
    seen.add(pairKey);
    mismatches.push({ displayed: displayedDomain, target: targetDomain });
  };

  // HTML anchors: <a ... href="https://...">visible text</a>
  const source = `${text}\n${html ?? ""}`;
  for (const m of source.matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1]!;
    const visible = m[2]!.replace(/<[^>]+>/g, " ").trim();
    const domInVisible = visible.match(/\b([a-z0-9-]+\.[a-z]{2,})\b/i);
    if (domInVisible) checkPair(domInVisible[1]!, href);
  }

  // Markdown links: [nuvellistalent.com](https://nuvellistalent.lovable.app/)
  for (const m of source.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/gi)) {
    const visible = m[1]!.trim();
    const href = m[2]!.trim();
    const domInVisible = visible.match(/\b([a-z0-9-]+\.[a-z]{2,})\b/i);
    if (domInVisible) checkPair(domInVisible[1]!, href);
  }

  return mismatches;
}

function detectUsStatesMentioned(text: string): string[] {
  const states = new Set<string>();
  // City, ST ZIP or City, ST
  for (const m of text.matchAll(/,\s*([A-Z]{2})(?:\s+\d{5}\b|\b)/g)) {
    if (US_STATE_CODES.has(m[1]!)) states.add(m[1]!);
  }
  // US phone area codes: +1-423-... or (423) ...
  for (const m of text.matchAll(/(?:\+?1[-.\s]?)?\(?(\d{3})\)?[-.\s]\d{3}[-.\s]\d{4}\b/g)) {
    const st = AREA_CODE_TO_STATE[m[1]!];
    if (st) states.add(st);
  }
  return [...states].sort();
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

export interface VerifyCounterpartyInput {
  domain?: string | null;
  url?: string | null;
  entityName?: string | null;
  sender?: string | null;
  subject?: string | null;
  body?: string | null;
  html?: string | null;
  /** Optional page text fetched during research gate. */
  pageText?: string | null;
  /** Optional peer sender count on the same domain (for blast-ring detection). */
  distinctSendersOnDomain?: number;
  /** Force fresh RDAP lookup even if cached within 7 days. */
  forceRefresh?: boolean;
}

export interface VerifyCounterpartyOptions extends DbOption {
  config?: Pick<Config, "scamAlerts">;
  now?: string;
  fetchRdap?: RdapFetcher;
  /** Skip RDAP network lookup (useful for fast synchronous inbox sweeps when only cached RDAP is desired). */
  cacheOnly?: boolean;
}

function scoreSignals(signals: CounterpartySignal[], hasVerifiedRdap: boolean): {
  riskScore: number;
  verdict: CounterpartyVerdict;
} {
  let score = 0;
  let hasHigh = false;
  let hasCaution = false;

  for (const s of signals) {
    if (s.severity === "high_risk") {
      hasHigh = true;
      score += 35;
    } else if (s.severity === "caution") {
      hasCaution = true;
      score += 20;
    } else {
      score += 5;
    }
  }

  const riskScore = Math.min(100, score);
  let verdict: CounterpartyVerdict = "unknown";
  if (hasHigh || riskScore >= 55) {
    verdict = "high_risk";
  } else if (hasCaution || riskScore >= 20) {
    verdict = "caution";
  } else if (hasVerifiedRdap) {
    verdict = "verified";
  }
  return { riskScore, verdict };
}

function runDeterministicChecks(
  input: VerifyCounterpartyInput,
  rdap: RdapMetadata | null,
  cfg: ResolvedScamAlertsConfig,
  db: DatabaseSync,
  nowMs: number,
): CounterpartySignal[] {
  const signals: CounterpartySignal[] = [];
  const normDomain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  const entityName = input.entityName?.trim() || null;
  const normEntity = canonicalCompanyKey(entityName);
  const combinedText = [input.subject, input.body, input.pageText].filter(Boolean).join("\n");

  // 1. Ledger cross-match against scam_incidents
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
      ) as Array<{
      id: string;
      category: string;
      entity_name: string;
      sender_domain: string | null;
      summary: string;
      verified: number;
    }>;

    if (incidentRows.length > 0) {
      const top = incidentRows[0]!;
      const verified = incidentRows.some((r) => r.verified === 1);
      signals.push({
        code: "scam_ledger_match",
        severity: verified ? "high_risk" : "caution",
        label: verified ? "Matched verified scam ledger entry" : "Matched unverified scam ledger entry",
        detail: `${top.entity_name} (${top.category}): ${top.summary}`,
      });
    }
  }

  // 2. RDAP domain age & metadata checks
  let domainAgeDays: number | null = null;
  if (rdap?.createdAt) {
    const createdMs = Date.parse(rdap.createdAt);
    if (Number.isFinite(createdMs) && nowMs >= createdMs) {
      domainAgeDays = Math.floor((nowMs - createdMs) / DAY_MS);
      if (domainAgeDays < cfg.highRiskDomainDays) {
        signals.push({
          code: "young_domain",
          severity: "high_risk",
          label: `Very young domain (${domainAgeDays} days old)`,
          detail: `${normDomain ?? rdap.domain} was registered ${domainAgeDays} days ago (${rdap.createdAt.slice(0, 10)}), below the ${cfg.highRiskDomainDays}-day high-risk threshold.`,
        });
      } else if (domainAgeDays < cfg.youngDomainDays) {
        signals.push({
          code: "young_domain",
          severity: "caution",
          label: `Young domain (${domainAgeDays} days old)`,
          detail: `${normDomain ?? rdap.domain} was registered ${domainAgeDays} days ago (${rdap.createdAt.slice(0, 10)}), below the ${cfg.youngDomainDays}-day caution threshold.`,
        });
      }

      // Claimed age contradiction
      const regYear = new Date(createdMs).getUTCFullYear();
      const estMatch = combinedText.match(CLAIMED_ESTABLISHED_YEAR);
      if (estMatch) {
        const claimedYear = Number(estMatch[1]);
        if (Number.isFinite(claimedYear) && regYear - claimedYear > 2) {
          signals.push({
            code: "claimed_age_contradiction",
            severity: "high_risk",
            label: `Claimed "Established ${claimedYear}" contradicts RDAP (${regYear})`,
            detail: `Text claims "${estMatch[0]}" but domain was registered ${rdap.createdAt.slice(0, 10)} (${regYear - claimedYear} years later).`,
          });
        }
      } else {
        const decMatch = combinedText.match(CLAIMED_DECADES);
        if (decMatch) {
          const claimedYears = decMatch[1]
            ? (NUMBER_WORDS[decMatch[1].toLowerCase()] ?? Number(decMatch[1])) * 10
            : Number(decMatch[2]);
          const actualYears = domainAgeDays / 365;
          if (Number.isFinite(claimedYears) && claimedYears - actualYears > 2) {
            signals.push({
              code: "claimed_age_contradiction",
              severity: "high_risk",
              label: `Claimed "${decMatch[0]}" contradicts young domain`,
              detail: `Text claims ${claimedYears}+ years of history while domain is ${domainAgeDays} days old (${rdap.createdAt.slice(0, 10)}).`,
            });
          }
        }
      }
    }
  }

  // Jurisdiction mismatch (offshore RDAP country for US/local pitch OR 3+ contradictory US states)
  const usStates = detectUsStatesMentioned(combinedText);
  const claimsUsPresence =
    usStates.length > 0 ||
    /\b(?:united\s+states|u\.s\.|us-based|omaha|nebraska|new\s+york|kansas\s+city|chicago|san\s+francisco)\b/i.test(
      combinedText,
    );
  if (rdap?.country && claimsUsPresence && !EXPECTED_US_COUNTRIES.has(rdap.country.toUpperCase())) {
    signals.push({
      code: "jurisdiction_mismatch",
      severity: "high_risk",
      label: `Offshore RDAP registrant (${rdap.country}) vs US pitch`,
      detail: `Domain registrant country is ${rdap.country} while outreach/site claims US presence${usStates.length > 0 ? ` (${usStates.join(", ")})` : ""}.`,
    });
  } else if (usStates.length >= 3) {
    signals.push({
      code: "jurisdiction_mismatch",
      severity: "caution",
      label: `Contradictory US locations (${usStates.join(", ")})`,
      detail: `Found ${usStates.length} different US states across signature, footer, phone area code, and policy text: ${usStates.join(", ")}.`,
    });
  }

  // 3. Template / link-mismatch / virtual-bank-address signals
  const mismatches = detectLinkDomainMismatches(combinedText, input.html);
  for (const m of mismatches.slice(0, 3)) {
    signals.push({
      code: "link_domain_mismatch",
      severity: "high_risk",
      label: `Link mismatch: ${m.displayed} → ${m.target}`,
      detail: `Displayed link "${m.displayed}" actually points to "${m.target}".`,
    });
  }

  const htmlAndText = `${combinedText}\n${input.html ?? ""}\n${input.url ?? ""}`;
  for (const [pattern, desc] of THROWAWAY_HOST_PATTERNS) {
    if (pattern.test(htmlAndText)) {
      signals.push({
        code: "throwaway_hosting_template",
        severity: "high_risk",
        label: "AI-app / throwaway hosting template",
        detail: `Detected ${desc} on claimed recruiting/company site or link.`,
      });
      break;
    }
  }

  for (const [pattern, desc] of VIRTUAL_BANK_ADDRESS_PATTERNS) {
    if (pattern.test(combinedText)) {
      signals.push({
        code: "virtual_bank_address",
        severity: "high_risk",
        label: "Virtual fintech bank address pasted as office",
        detail: `Address matches ${desc}.`,
      });
      break;
    }
  }

  // 4. Inbound outreach heuristics
  if (input.sender) {
    const senderDom = normalizeDomain(input.sender);
    if (senderDom && CONSUMER_EMAIL_DOMAINS.has(senderDom)) {
      if (EXEC_MANDATE_RE.test(combinedText) || JD_BAIT_RE.test(combinedText)) {
        signals.push({
          code: "consumer_email_exec_pitch",
          severity: "caution",
          label: `Consumer email (@${senderDom}) pitching unnamed executive role / JD`,
          detail: `Outreach from free consumer domain @${senderDom} pitches an unnamed executive/fractional mandate or asks to reply for the JD/full brief.`,
        });
      }
    }
  }

  if (COACHING_SIGNATURE_RE.test(combinedText) && (JD_BAIT_RE.test(combinedText) || /\b(?:jd|job\s+description|full\s+brief)\b/i.test(combinedText))) {
    signals.push({
      code: "coaching_jd_bait",
      severity: "high_risk",
      label: "Coaching / CV-service JD-bait funnel",
      detail: "Message offers a Job Description / brief while signature markets career coaching, career strategy, or resume-writing services.",
    });
  }

  if (BOUNCE_511_RE.test(combinedText)) {
    signals.push({
      code: "bounce_on_reply",
      severity: "high_risk",
      label: "Hard bounce (5.1.1) on reply",
      detail: "Reply bounced with 5.1.1 / recipient address rejected, typical of throwaway blast domains.",
    });
  }

  // Multi-sender blast-ring correlation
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
  if (
    distinctSenders >= 2 &&
    normDomain &&
    !CONSUMER_EMAIL_DOMAINS.has(normDomain) &&
    (domainAgeDays === null || domainAgeDays < cfg.youngDomainDays)
  ) {
    signals.push({
      code: "blast_ring_multi_sender",
      severity: "high_risk",
      label: `Multi-sender blast ring (${distinctSenders} senders on ${normDomain})`,
      detail: `${distinctSenders} distinct senders on ${normDomain} sending outreach${domainAgeDays !== null ? ` on a ${domainAgeDays}-day-old domain` : ""}.`,
    });
  }

  return signals;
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

  const signals = runDeterministicChecks(input, rdap, cfg, db, nowMs);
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

  const signals = runDeterministicChecks(input, rdap, cfg, db, nowMs);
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
