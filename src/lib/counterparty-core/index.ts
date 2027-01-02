import type { CounterpartySignal, CounterpartyVerdict, ScamAlertsConfig } from "./types.js";
export type * from "./types.js";

export interface KnownScamIncident {
  entity_name: string;
  category: string;
  summary: string;
  verified: number;
}

const DAY_MS = 86_400_000;
export const RDAP_CACHE_TTL_MS = 7 * DAY_MS;

export type ResolvedScamAlertsConfig = Required<ScamAlertsConfig>;

export function resolveScamAlertsConfig(
  config?: { scamAlerts?: ScamAlertsConfig },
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

export function scoreSignals(signals: CounterpartySignal[], hasVerifiedRdap: boolean): {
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

export function runDeterministicChecks(
  input: VerifyCounterpartyInput,
  rdap: RdapMetadata | null,
  cfg: ResolvedScamAlertsConfig,
  incidentRows: readonly KnownScamIncident[],
  nowMs: number,
): CounterpartySignal[] {
  const signals: CounterpartySignal[] = [];
  const normDomain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  const combinedText = [input.subject, input.body, input.pageText].filter(Boolean).join("\n");

  // The host supplies matching ledger entries, in priority order.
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
  const distinctSenders = input.distinctSendersOnDomain ?? 0;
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

export interface VerifyCounterpartyOptions {
  config?: { scamAlerts?: ScamAlertsConfig };
  now?: string;
  /** Already matched ledger entries, highest priority first. */
  incidents?: readonly KnownScamIncident[];
  /** Supplying metadata (including null) avoids network access. */
  rdap?: RdapMetadata | null;
  fetchRdap?: RdapFetcher;
  cacheOnly?: boolean;
}

/** Stateless verification. No database, environment variables, or app imports. */
export async function verifyCounterparty(input: VerifyCounterpartyInput, opts: VerifyCounterpartyOptions = {}) {
  const cfg = resolveScamAlertsConfig(opts.config);
  const domain = normalizeDomain(input.domain ?? input.sender ?? input.url);
  let rdap = opts.rdap ?? null;
  if (opts.rdap === undefined && cfg.rdapEnabled && !opts.cacheOnly && domain && !isConsumerEmailDomain(domain)) {
    try {
      rdap = await (opts.fetchRdap ?? fetchRdapMetadata)(domain, cfg.rdapTimeoutMs);
    } catch {
      rdap = null;
    }
  }
  const signals = runDeterministicChecks(input, rdap, cfg, opts.incidents ?? [], Date.parse(opts.now ?? new Date().toISOString()));
  return { domain, rdap, signals, ...scoreSignals(signals, Boolean(rdap?.createdAt)) };
}
