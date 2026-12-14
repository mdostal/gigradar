// Generic business funding, grant, loan, tax-credit, and GovCon readiness store.
// Strictly user-agnostic OSS core: user business profiles, opportunity catalogs,
// readiness checklists, and active pursuits live solely in the local SQLite DB.
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";
import { ensurePeopleSchema, upsertPerson, type UpsertPersonInput } from "./people.js";

export const FUNDING_JURISDICTIONS = ["federal", "state", "local", "regional"] as const;
export const FUNDING_KINDS = [
  "grant",
  "match-grant",
  "loan",
  "tax-credit",
  "incubator",
  "accelerator",
  "govcon-support",
  "contract",
] as const;
export const FUNDING_OPP_STATUSES = ["open", "rolling", "upcoming", "paused", "closed"] as const;
export const FUNDING_ODDS_RATINGS = ["very-high", "high", "medium", "med-low", "low"] as const;
export const FUNDING_EFFORT_RATINGS = ["low", "low-med", "medium", "med-high", "high"] as const;
export const FUNDING_PREREQ_CATEGORIES = [
  "registration",
  "tax",
  "certification",
  "financial",
  "partner",
  "artifact",
] as const;
export const FUNDING_PREREQ_STATUSES = [
  "not-started",
  "in-progress",
  "ready",
  "blocked",
  "expired",
] as const;
export const FUNDING_APP_STAGES = [
  "discovered",
  "evaluating",
  "prereqs",
  "drafting",
  "partner-outreach",
  "submitted",
  "awarded",
  "declined",
  "paused",
] as const;
export const FUNDING_GOALS = [
  "all",
  "fastest-cash",
  "non-dilutive",
  "equipment-capex",
  "rd-stack",
  "govcon",
] as const;

/**
 * Where the owner stands on an opportunity. `parked` = not now (revisit later),
 * `passed` = no. Both take it out of `suggestFundingOptions` recommendations
 * but keep it, and the reasons, readable.
 */
export const FUNDING_DECISIONS = ["undecided", "pursue", "parked", "passed"] as const;

export type FundingDecision = (typeof FUNDING_DECISIONS)[number];
export type FundingJurisdiction = (typeof FUNDING_JURISDICTIONS)[number];
export type FundingKind = (typeof FUNDING_KINDS)[number];
export type FundingOpportunityStatus = (typeof FUNDING_OPP_STATUSES)[number];
export type FundingOddsRating = (typeof FUNDING_ODDS_RATINGS)[number];
export type FundingEffortRating = (typeof FUNDING_EFFORT_RATINGS)[number];
export type FundingPrereqCategory = (typeof FUNDING_PREREQ_CATEGORIES)[number];
export type FundingPrereqStatus = (typeof FUNDING_PREREQ_STATUSES)[number];
export type FundingApplicationStage = (typeof FUNDING_APP_STAGES)[number];
export type FundingGoal = (typeof FUNDING_GOALS)[number];

export interface FundingTrack {
  id: string;
  name: string;
  description?: string;
  tags?: string[];
}

export interface FundingProfileInput {
  businessName: string;
  entityType?: string | null;
  state?: string | null;
  county?: string | null;
  city?: string | null;
  headcount?: number | null;
  annualRevenueBand?: string | null;
  naicsCodes?: string[];
  certifications?: string[];
  tracks?: FundingTrack[];
  availableMatchCash?: number | null;
  notes?: string | null;
}

export interface StoredFundingProfile {
  id: string;
  businessName: string;
  entityType: string | null;
  state: string | null;
  county: string | null;
  city: string | null;
  headcount: number | null;
  annualRevenueBand: string | null;
  naicsCodes: string[];
  certifications: string[];
  tracks: FundingTrack[];
  availableMatchCash: number | null;
  notes: string | null;
  updatedAt: string;
}

export interface FundingOpportunityInput {
  slug: string;
  title: string;
  agency: string;
  jurisdiction: FundingJurisdiction;
  region?: string | null;
  kind: FundingKind;
  maxAmount?: number | null;
  minAmount?: number | null;
  matchPct?: number | null;
  repaymentTerms?: string | null;
  status?: FundingOpportunityStatus;
  deadlineAt?: string | null;
  tracks?: string[];
  requiredPrereqs?: string[];
  eligibilityNotes?: string | null;
  stackingNotes?: string | null;
  watchouts?: string | null;
  sourceUrl?: string | null;
  oddsRating?: FundingOddsRating | null;
  effortRating?: FundingEffortRating | null;
  fitOverride?: number | null;
}

export interface StoredFundingOpportunity {
  id: number;
  slug: string;
  title: string;
  agency: string;
  jurisdiction: FundingJurisdiction;
  region: string | null;
  kind: FundingKind;
  maxAmount: number | null;
  minAmount: number | null;
  matchPct: number | null;
  repaymentTerms: string | null;
  status: FundingOpportunityStatus;
  deadlineAt: string | null;
  tracks: string[];
  requiredPrereqs: string[];
  eligibilityNotes: string | null;
  stackingNotes: string | null;
  watchouts: string | null;
  sourceUrl: string | null;
  oddsRating: FundingOddsRating | null;
  effortRating: FundingEffortRating | null;
  fitOverride: number | null;
  updatedAt: string;
  /** The most recently recorded decision, or null when none was recorded. */
  decision: StoredFundingDecision | null;
}

export interface FundingDecisionInput {
  opportunitySlug: string;
  decision: FundingDecision;
  /** One or two sentences: why this is the decision. */
  summary: string;
  reasonsFor?: string[];
  reasonsAgainst?: string[];
  /** Facts still missing that could change the decision. */
  openQuestions?: string[];
  /** What would have to change for this to be looked at again. */
  revisitWhen?: string | null;
  /** Defaults to now. */
  decidedAt?: string | null;
}

export interface StoredFundingDecision {
  id: number;
  decision: FundingDecision;
  summary: string;
  reasonsFor: string[];
  reasonsAgainst: string[];
  openQuestions: string[];
  revisitWhen: string | null;
  decidedAt: string;
}

export interface FundingOpportunityDetail {
  opportunity: StoredFundingOpportunity;
  /** Every recorded decision, newest first; the first one is the current one. */
  decisionHistory: StoredFundingDecision[];
  /** Score, readiness and match-cash evaluation for this opportunity alone. */
  evaluation: Omit<FundingRecommendation, "opportunity">;
  application: StoredFundingApplication | null;
}

export interface FundingOpportunityFilter {
  jurisdiction?: FundingJurisdiction;
  kind?: FundingKind;
  status?: FundingOpportunityStatus;
  track?: string;
  includeClosed?: boolean;
  query?: string;
}

export interface FundingPrereqInput {
  code: string;
  title: string;
  category: FundingPrereqCategory;
  status?: FundingPrereqStatus;
  expiresAt?: string | null;
  ownerNote?: string | null;
  url?: string | null;
}

export interface StoredFundingPrereq {
  id: number;
  code: string;
  title: string;
  category: FundingPrereqCategory;
  status: FundingPrereqStatus;
  expiresAt: string | null;
  ownerNote: string | null;
  url: string | null;
  updatedAt: string;
}

export interface FundingChecklistItem {
  label: string;
  done: boolean;
  note?: string;
}

export interface FundingApplicationInput {
  opportunitySlug?: string;
  opportunityId?: number;
  stage?: FundingApplicationStage;
  track?: string | null;
  requestedAmount?: number | null;
  checklist?: FundingChecklistItem[];
  draftNotes?: string | null;
  nextAction?: string | null;
  followUpAt?: string | null;
  submittedAt?: string | null;
  people?: (UpsertPersonInput & { role?: string })[];
}

export interface FundingApplicationUpdate {
  stage?: FundingApplicationStage;
  track?: string | null;
  requestedAmount?: number | null;
  checklist?: FundingChecklistItem[];
  draftNotes?: string | null;
  nextAction?: string | null;
  followUpAt?: string | null;
  submittedAt?: string | null;
  addPeople?: (UpsertPersonInput & { role?: string })[];
}

export interface StoredFundingApplication {
  id: number;
  opportunityId: number;
  opportunitySlug: string;
  opportunityTitle: string;
  agency: string;
  kind: FundingKind;
  stage: FundingApplicationStage;
  track: string | null;
  requestedAmount: number | null;
  checklist: FundingChecklistItem[];
  draftNotes: string | null;
  nextAction: string | null;
  followUpAt: string | null;
  submittedAt: string | null;
  updatedAt: string;
  people: { id: number; name: string; role: string | null }[];
}

export interface FundingRecommendation {
  opportunity: StoredFundingOpportunity;
  fitScore: number;
  readinessPct: number;
  matchedTracks: string[];
  missingPrereqs: { code: string; title: string; status: FundingPrereqStatus | "missing" }[];
  estimatedCashMatch: number | null;
  reasons: string[];
  warnings: string[];
  applicationStage: FundingApplicationStage | null;
}

export interface FundingSuggestionsResult {
  goal: FundingGoal;
  profileConfigured: boolean;
  totalConsidered: number;
  readyPrereqCount: number;
  totalPrereqCount: number;
  recommendations: FundingRecommendation[];
  /** Opportunities left out because the owner parked or passed on them, with the reason. */
  setAside: { slug: string; title: string; decision: FundingDecision; summary: string; revisitWhen: string | null; decidedAt: string }[];
}

const DEFAULT_PROFILE_ID = "default";
const initialized = new WeakSet<object>();

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function validateOptionalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new URL(trimmed);
  if (!["https:", "http:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Enter an HTTP or HTTPS link without credentials.");
  }
  return parsed.href;
}

function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ts = Date.parse(trimmed);
  if (Number.isNaN(ts)) throw new Error(`Invalid date value: ${raw}`);
  return trimmed;
}

export function ensureFundingSchema(db: ReturnType<typeof getDb>): void {
  if (initialized.has(db)) return;
  ensurePeopleSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS funding_profiles (
      id TEXT PRIMARY KEY,
      business_name TEXT NOT NULL,
      entity_type TEXT,
      state TEXT,
      county TEXT,
      city TEXT,
      headcount INTEGER,
      annual_revenue_band TEXT,
      naics_codes_json TEXT NOT NULL DEFAULT '[]',
      certifications_json TEXT NOT NULL DEFAULT '[]',
      tracks_json TEXT NOT NULL DEFAULT '[]',
      available_match_cash REAL,
      notes TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS funding_opportunities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      agency TEXT NOT NULL,
      jurisdiction TEXT NOT NULL,
      region TEXT,
      kind TEXT NOT NULL,
      max_amount REAL,
      min_amount REAL,
      match_pct REAL,
      repayment_terms TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      deadline_at TEXT,
      tracks_json TEXT NOT NULL DEFAULT '[]',
      required_prereqs_json TEXT NOT NULL DEFAULT '[]',
      eligibility_notes TEXT,
      stacking_notes TEXT,
      watchouts TEXT,
      source_url TEXT,
      odds_rating TEXT,
      effort_rating TEXT,
      fit_override REAL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS funding_readiness_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'not-started',
      expires_at TEXT,
      owner_note TEXT,
      url TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS funding_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      opportunity_id INTEGER NOT NULL UNIQUE REFERENCES funding_opportunities(id) ON DELETE CASCADE,
      stage TEXT NOT NULL DEFAULT 'evaluating',
      track TEXT,
      requested_amount REAL,
      checklist_json TEXT NOT NULL DEFAULT '[]',
      draft_notes TEXT,
      next_action TEXT,
      follow_up_at TEXT,
      submitted_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS funding_application_people (
      application_id INTEGER NOT NULL REFERENCES funding_applications(id) ON DELETE CASCADE,
      person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      role TEXT,
      PRIMARY KEY (application_id, person_id)
    );

    CREATE TABLE IF NOT EXISTS funding_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      opportunity_id INTEGER NOT NULL REFERENCES funding_opportunities(id) ON DELETE CASCADE,
      decision TEXT NOT NULL,
      summary TEXT NOT NULL,
      reasons_for_json TEXT NOT NULL DEFAULT '[]',
      reasons_against_json TEXT NOT NULL DEFAULT '[]',
      open_questions_json TEXT NOT NULL DEFAULT '[]',
      revisit_when TEXT,
      decided_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_funding_decisions_opp ON funding_decisions(opportunity_id, id);
    CREATE INDEX IF NOT EXISTS idx_funding_opps_status ON funding_opportunities(status, jurisdiction, kind);
    CREATE INDEX IF NOT EXISTS idx_funding_apps_stage ON funding_applications(stage, follow_up_at);
  `);
  initialized.add(db);
}

function open(opts: DbOption) {
  const db = opts.db ?? getDb();
  ensureFundingSchema(db);
  return db;
}

interface RawProfileRow {
  id: string;
  business_name: string;
  entity_type: string | null;
  state: string | null;
  county: string | null;
  city: string | null;
  headcount: number | null;
  annual_revenue_band: string | null;
  naics_codes_json: string;
  certifications_json: string;
  tracks_json: string;
  available_match_cash: number | null;
  notes: string | null;
  updated_at: string;
}

function hydrateProfile(row: RawProfileRow): StoredFundingProfile {
  return {
    id: row.id,
    businessName: row.business_name,
    entityType: row.entity_type,
    state: row.state,
    county: row.county,
    city: row.city,
    headcount: row.headcount,
    annualRevenueBand: row.annual_revenue_band,
    naicsCodes: parseJsonArray<string>(row.naics_codes_json),
    certifications: parseJsonArray<string>(row.certifications_json),
    tracks: parseJsonArray<FundingTrack>(row.tracks_json),
    availableMatchCash: row.available_match_cash,
    notes: row.notes,
    updatedAt: row.updated_at,
  };
}

export function getFundingProfile(opts: DbOption = {}): StoredFundingProfile | null {
  const db = open(opts);
  const row = db
    .prepare("SELECT * FROM funding_profiles WHERE id = ?")
    .get(DEFAULT_PROFILE_ID) as unknown as RawProfileRow | undefined;
  return row ? hydrateProfile(row) : null;
}

export function saveFundingProfile(input: FundingProfileInput, opts: DbOption = {}): StoredFundingProfile {
  const db = open(opts);
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO funding_profiles (
      id, business_name, entity_type, state, county, city, headcount,
      annual_revenue_band, naics_codes_json, certifications_json, tracks_json,
      available_match_cash, notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      business_name = excluded.business_name,
      entity_type = excluded.entity_type,
      state = excluded.state,
      county = excluded.county,
      city = excluded.city,
      headcount = excluded.headcount,
      annual_revenue_band = excluded.annual_revenue_band,
      naics_codes_json = excluded.naics_codes_json,
      certifications_json = excluded.certifications_json,
      tracks_json = excluded.tracks_json,
      available_match_cash = excluded.available_match_cash,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `).run(
    DEFAULT_PROFILE_ID,
    input.businessName.trim(),
    input.entityType ?? null,
    input.state ?? null,
    input.county ?? null,
    input.city ?? null,
    input.headcount ?? null,
    input.annualRevenueBand ?? null,
    JSON.stringify(input.naicsCodes ?? []),
    JSON.stringify(input.certifications ?? []),
    JSON.stringify(input.tracks ?? []),
    input.availableMatchCash ?? null,
    input.notes ?? null,
    now,
  );
  return getFundingProfile({ db })!;
}

interface RawOpportunityRow {
  id: number;
  slug: string;
  title: string;
  agency: string;
  jurisdiction: FundingJurisdiction;
  region: string | null;
  kind: FundingKind;
  max_amount: number | null;
  min_amount: number | null;
  match_pct: number | null;
  repayment_terms: string | null;
  status: FundingOpportunityStatus;
  deadline_at: string | null;
  tracks_json: string;
  required_prereqs_json: string;
  eligibility_notes: string | null;
  stacking_notes: string | null;
  watchouts: string | null;
  source_url: string | null;
  odds_rating: FundingOddsRating | null;
  effort_rating: FundingEffortRating | null;
  fit_override: number | null;
  updated_at: string;
}

interface RawDecisionRow {
  id: number;
  decision: FundingDecision;
  summary: string;
  reasons_for_json: string;
  reasons_against_json: string;
  open_questions_json: string;
  revisit_when: string | null;
  decided_at: string;
}

// Newest recorded first. Ordered by id, not decided_at: a decision can be
// backdated, but the last one recorded is always the one that stands.
function decisionsFor(db: ReturnType<typeof open>, opportunityId: number, limit = -1): StoredFundingDecision[] {
  const rows = db
    .prepare("SELECT * FROM funding_decisions WHERE opportunity_id = ? ORDER BY id DESC LIMIT ?")
    .all(opportunityId, limit) as unknown as RawDecisionRow[];
  return rows.map((row) => ({
    id: row.id,
    decision: row.decision,
    summary: row.summary,
    reasonsFor: parseJsonArray<string>(row.reasons_for_json),
    reasonsAgainst: parseJsonArray<string>(row.reasons_against_json),
    openQuestions: parseJsonArray<string>(row.open_questions_json),
    revisitWhen: row.revisit_when,
    decidedAt: row.decided_at,
  }));
}

function hydrateOpportunity(db: ReturnType<typeof open>, row: RawOpportunityRow): StoredFundingOpportunity {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    agency: row.agency,
    jurisdiction: row.jurisdiction,
    region: row.region,
    kind: row.kind,
    maxAmount: row.max_amount,
    minAmount: row.min_amount,
    matchPct: row.match_pct,
    repaymentTerms: row.repayment_terms,
    status: row.status,
    deadlineAt: row.deadline_at,
    tracks: parseJsonArray<string>(row.tracks_json),
    requiredPrereqs: parseJsonArray<string>(row.required_prereqs_json),
    eligibilityNotes: row.eligibility_notes,
    stackingNotes: row.stacking_notes,
    watchouts: row.watchouts,
    sourceUrl: row.source_url,
    oddsRating: row.odds_rating,
    effortRating: row.effort_rating,
    fitOverride: row.fit_override,
    updatedAt: row.updated_at,
    decision: decisionsFor(db, row.id, 1)[0] ?? null,
  };
}

/** Append a decision with its reasons. Earlier decisions stay in the history. */
export function recordFundingDecision(input: FundingDecisionInput, opts: DbOption = {}): StoredFundingOpportunity {
  const db = open(opts);
  const slug = input.opportunitySlug.trim().toLowerCase();
  const summary = input.summary.trim();
  if (!summary) throw new Error("Give a summary: why this is the decision.");
  const row = db
    .prepare("SELECT * FROM funding_opportunities WHERE slug = ?")
    .get(slug) as unknown as RawOpportunityRow | undefined;
  if (!row) throw new Error(`No funding opportunity with slug "${slug}".`);

  db.prepare(`
    INSERT INTO funding_decisions (
      opportunity_id, decision, summary, reasons_for_json, reasons_against_json,
      open_questions_json, revisit_when, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    row.id,
    input.decision,
    summary,
    JSON.stringify(input.reasonsFor ?? []),
    JSON.stringify(input.reasonsAgainst ?? []),
    JSON.stringify(input.openQuestions ?? []),
    input.revisitWhen?.trim() || null,
    normalizeIsoDate(input.decidedAt) ?? new Date().toISOString(),
  );
  return hydrateOpportunity(db, row);
}

/** Everything needed to discuss one opportunity: facts, score, pursuit, and every decision with its reasons. */
export function getFundingOpportunity(slug: string, opts: DbOption = {}): FundingOpportunityDetail | null {
  const db = open(opts);
  const row = db
    .prepare("SELECT * FROM funding_opportunities WHERE slug = ?")
    .get(slug.trim().toLowerCase()) as unknown as RawOpportunityRow | undefined;
  if (!row) return null;
  const opportunity = hydrateOpportunity(db, row);
  const { opportunity: _opportunity, ...evaluation } = createEvaluator(db, "all")(opportunity);
  return {
    opportunity,
    decisionHistory: decisionsFor(db, row.id),
    evaluation,
    application: listFundingApplications({}, { db }).find((a) => a.opportunityId === row.id) ?? null,
  };
}

export function upsertFundingOpportunity(
  input: FundingOpportunityInput,
  opts: DbOption = {},
): StoredFundingOpportunity {
  const db = open(opts);
  const now = new Date().toISOString();
  const slug = input.slug.trim().toLowerCase();
  const sourceUrl = validateOptionalUrl(input.sourceUrl);
  const deadlineAt = normalizeIsoDate(input.deadlineAt);

  db.prepare(`
    INSERT INTO funding_opportunities (
      slug, title, agency, jurisdiction, region, kind, max_amount, min_amount,
      match_pct, repayment_terms, status, deadline_at, tracks_json,
      required_prereqs_json, eligibility_notes, stacking_notes, watchouts,
      source_url, odds_rating, effort_rating, fit_override, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      agency = excluded.agency,
      jurisdiction = excluded.jurisdiction,
      region = excluded.region,
      kind = excluded.kind,
      max_amount = excluded.max_amount,
      min_amount = excluded.min_amount,
      match_pct = excluded.match_pct,
      repayment_terms = excluded.repayment_terms,
      status = excluded.status,
      deadline_at = excluded.deadline_at,
      tracks_json = excluded.tracks_json,
      required_prereqs_json = excluded.required_prereqs_json,
      eligibility_notes = excluded.eligibility_notes,
      stacking_notes = excluded.stacking_notes,
      watchouts = excluded.watchouts,
      source_url = excluded.source_url,
      odds_rating = excluded.odds_rating,
      effort_rating = excluded.effort_rating,
      fit_override = excluded.fit_override,
      updated_at = excluded.updated_at
  `).run(
    slug,
    input.title.trim(),
    input.agency.trim(),
    input.jurisdiction,
    input.region ?? null,
    input.kind,
    input.maxAmount ?? null,
    input.minAmount ?? null,
    input.matchPct ?? null,
    input.repaymentTerms ?? null,
    input.status ?? "open",
    deadlineAt,
    JSON.stringify(input.tracks ?? []),
    JSON.stringify(input.requiredPrereqs ?? []),
    input.eligibilityNotes ?? null,
    input.stackingNotes ?? null,
    input.watchouts ?? null,
    sourceUrl,
    input.oddsRating ?? null,
    input.effortRating ?? null,
    input.fitOverride ?? null,
    now,
  );

  const row = db
    .prepare("SELECT * FROM funding_opportunities WHERE slug = ?")
    .get(slug) as unknown as RawOpportunityRow;
  return hydrateOpportunity(db, row);
}

export function listFundingOpportunities(
  filter: FundingOpportunityFilter = {},
  opts: DbOption = {},
): StoredFundingOpportunity[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (filter.jurisdiction) {
    clauses.push("jurisdiction = ?");
    params.push(filter.jurisdiction);
  }
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    clauses.push("status = ?");
    params.push(filter.status);
  } else if (!filter.includeClosed) {
    clauses.push("status != 'closed'");
  }

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM funding_opportunities ${where} ORDER BY COALESCE(fit_override, 0) DESC, COALESCE(max_amount, 0) DESC, title ASC`)
    .all(...params) as unknown as RawOpportunityRow[];

  let items = rows.map((row) => hydrateOpportunity(db, row));
  if (filter.track) {
    const target = filter.track.trim().toLowerCase();
    items = items.filter((o) => o.tracks.some((t) => t.toLowerCase() === target));
  }
  if (filter.query) {
    const q = filter.query.trim().toLowerCase();
    items = items.filter((o) =>
      [o.title, o.agency, o.region ?? "", o.eligibilityNotes ?? "", o.stackingNotes ?? "", o.watchouts ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q),
    );
  }
  return items;
}

interface RawPrereqRow {
  id: number;
  code: string;
  title: string;
  category: FundingPrereqCategory;
  status: FundingPrereqStatus;
  expires_at: string | null;
  owner_note: string | null;
  url: string | null;
  updated_at: string;
}

function hydratePrereq(row: RawPrereqRow): StoredFundingPrereq {
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    category: row.category,
    status: row.status,
    expiresAt: row.expires_at,
    ownerNote: row.owner_note,
    url: row.url,
    updatedAt: row.updated_at,
  };
}

export function upsertFundingPrereq(input: FundingPrereqInput, opts: DbOption = {}): StoredFundingPrereq {
  const db = open(opts);
  const now = new Date().toISOString();
  const code = input.code.trim().toLowerCase();
  const url = validateOptionalUrl(input.url);
  const expiresAt = normalizeIsoDate(input.expiresAt);

  db.prepare(`
    INSERT INTO funding_readiness_items (code, title, category, status, expires_at, owner_note, url, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      title = excluded.title,
      category = excluded.category,
      status = excluded.status,
      expires_at = excluded.expires_at,
      owner_note = excluded.owner_note,
      url = excluded.url,
      updated_at = excluded.updated_at
  `).run(code, input.title.trim(), input.category, input.status ?? "not-started", expiresAt, input.ownerNote ?? null, url, now);

  const row = db
    .prepare("SELECT * FROM funding_readiness_items WHERE code = ?")
    .get(code) as unknown as RawPrereqRow;
  return hydratePrereq(row);
}

export function listFundingPrereqs(opts: DbOption = {}): StoredFundingPrereq[] {
  const db = open(opts);
  const rows = db
    .prepare("SELECT * FROM funding_readiness_items ORDER BY category, code")
    .all() as unknown as RawPrereqRow[];
  return rows.map(hydratePrereq);
}

interface RawApplicationRow {
  id: number;
  opportunity_id: number;
  opportunity_slug: string;
  opportunity_title: string;
  agency: string;
  kind: FundingKind;
  stage: FundingApplicationStage;
  track: string | null;
  requested_amount: number | null;
  checklist_json: string;
  draft_notes: string | null;
  next_action: string | null;
  follow_up_at: string | null;
  submitted_at: string | null;
  updated_at: string;
}

const APP_SELECT = `
  SELECT
    a.id, a.opportunity_id, o.slug AS opportunity_slug, o.title AS opportunity_title,
    o.agency, o.kind, a.stage, a.track, a.requested_amount, a.checklist_json,
    a.draft_notes, a.next_action, a.follow_up_at, a.submitted_at, a.updated_at
  FROM funding_applications a
  JOIN funding_opportunities o ON o.id = a.opportunity_id
`;

function hydrateApplication(db: ReturnType<typeof open>, row: RawApplicationRow): StoredFundingApplication {
  const people = db
    .prepare(`
      SELECT p.id, p.name, ap.role
      FROM funding_application_people ap
      JOIN people p ON p.id = ap.person_id
      WHERE ap.application_id = ?
      ORDER BY p.name, p.id
    `)
    .all(row.id) as { id: number; name: string; role: string | null }[];

  return {
    id: row.id,
    opportunityId: row.opportunity_id,
    opportunitySlug: row.opportunity_slug,
    opportunityTitle: row.opportunity_title,
    agency: row.agency,
    kind: row.kind,
    stage: row.stage,
    track: row.track,
    requestedAmount: row.requested_amount,
    checklist: parseJsonArray<FundingChecklistItem>(row.checklist_json),
    draftNotes: row.draft_notes,
    nextAction: row.next_action,
    followUpAt: row.follow_up_at,
    submittedAt: row.submitted_at,
    updatedAt: row.updated_at,
    people,
  };
}

export function startFundingApplication(
  input: FundingApplicationInput,
  opts: DbOption = {},
): StoredFundingApplication {
  const db = open(opts);
  return withTransaction(db, () => {
    const opp = input.opportunityId
      ? (db.prepare("SELECT * FROM funding_opportunities WHERE id = ?").get(input.opportunityId) as unknown as RawOpportunityRow | undefined)
      : input.opportunitySlug
        ? (db.prepare("SELECT * FROM funding_opportunities WHERE slug = ?").get(input.opportunitySlug.trim().toLowerCase()) as unknown as RawOpportunityRow | undefined)
        : undefined;
    if (!opp) {
      throw new Error("Provide a valid opportunitySlug or opportunityId that exists in funding_opportunities.");
    }

    const prereqMap = new Map(listFundingPrereqs({ db }).map((p) => [p.code, p]));
    const reqPrereqs = parseJsonArray<string>(opp.required_prereqs_json);
    const defaultChecklist: FundingChecklistItem[] = reqPrereqs.map((code) => {
      const found = prereqMap.get(code);
      return {
        label: found ? `${found.title} (${code})` : `Complete prerequisite: ${code}`,
        done: found?.status === "ready",
      };
    });

    const checklist = input.checklist ?? defaultChecklist;
    const now = new Date().toISOString();
    const followUpAt = normalizeIsoDate(input.followUpAt);
    const submittedAt = normalizeIsoDate(input.submittedAt);

    db.prepare(`
      INSERT INTO funding_applications (
        opportunity_id, stage, track, requested_amount, checklist_json,
        draft_notes, next_action, follow_up_at, submitted_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(opportunity_id) DO UPDATE SET
        stage = COALESCE(excluded.stage, funding_applications.stage),
        track = COALESCE(excluded.track, funding_applications.track),
        requested_amount = COALESCE(excluded.requested_amount, funding_applications.requested_amount),
        checklist_json = CASE WHEN excluded.checklist_json != '[]' THEN excluded.checklist_json ELSE funding_applications.checklist_json END,
        draft_notes = COALESCE(excluded.draft_notes, funding_applications.draft_notes),
        next_action = COALESCE(excluded.next_action, funding_applications.next_action),
        follow_up_at = COALESCE(excluded.follow_up_at, funding_applications.follow_up_at),
        submitted_at = COALESCE(excluded.submitted_at, funding_applications.submitted_at),
        updated_at = excluded.updated_at
    `).run(
      opp.id,
      input.stage ?? "evaluating",
      input.track ?? null,
      input.requestedAmount ?? opp.max_amount ?? null,
      JSON.stringify(checklist),
      input.draftNotes ?? null,
      input.nextAction ?? null,
      followUpAt,
      submittedAt,
      now,
    );

    const row = db
      .prepare(`${APP_SELECT} WHERE a.opportunity_id = ?`)
      .get(opp.id) as unknown as RawApplicationRow;

    if (input.people?.length) {
      const linkStmt = db.prepare(
        "INSERT INTO funding_application_people (application_id, person_id, role) VALUES (?, ?, ?) ON CONFLICT(application_id, person_id) DO UPDATE SET role = COALESCE(excluded.role, funding_application_people.role)",
      );
      for (const person of input.people) {
        const { role, ...personInput } = person;
        const stored = upsertPerson(personInput, { db });
        linkStmt.run(row.id, stored.id, role ?? null);
      }
    }

    return hydrateApplication(db, row);
  });
}

export function updateFundingApplication(
  id: number,
  input: FundingApplicationUpdate,
  opts: DbOption = {},
): StoredFundingApplication {
  const db = open(opts);
  return withTransaction(db, () => {
    const existing = db.prepare(`${APP_SELECT} WHERE a.id = ?`).get(id) as unknown as RawApplicationRow | undefined;
    if (!existing) throw new Error(`No funding application with id ${id}.`);

    const now = new Date().toISOString();
    const followUpAt = input.followUpAt === undefined ? existing.follow_up_at : normalizeIsoDate(input.followUpAt);
    const submittedAt =
      input.submittedAt === undefined
        ? input.stage === "submitted" && !existing.submitted_at
          ? now
          : existing.submitted_at
        : normalizeIsoDate(input.submittedAt);

    db.prepare(`
      UPDATE funding_applications SET
        stage = ?, track = ?, requested_amount = ?, checklist_json = ?,
        draft_notes = ?, next_action = ?, follow_up_at = ?, submitted_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      input.stage ?? existing.stage,
      input.track === undefined ? existing.track : input.track,
      input.requestedAmount === undefined ? existing.requested_amount : input.requestedAmount,
      input.checklist === undefined ? existing.checklist_json : JSON.stringify(input.checklist),
      input.draftNotes === undefined ? existing.draft_notes : input.draftNotes,
      input.nextAction === undefined ? existing.next_action : input.nextAction,
      followUpAt,
      submittedAt,
      now,
      id,
    );

    if (input.addPeople?.length) {
      const linkStmt = db.prepare(
        "INSERT INTO funding_application_people (application_id, person_id, role) VALUES (?, ?, ?) ON CONFLICT(application_id, person_id) DO UPDATE SET role = COALESCE(excluded.role, funding_application_people.role)",
      );
      for (const person of input.addPeople) {
        const { role, ...personInput } = person;
        const stored = upsertPerson(personInput, { db });
        linkStmt.run(id, stored.id, role ?? null);
      }
    }

    const updated = db.prepare(`${APP_SELECT} WHERE a.id = ?`).get(id) as unknown as RawApplicationRow;
    return hydrateApplication(db, updated);
  });
}

export function listFundingApplications(
  filter: { stage?: FundingApplicationStage } = {},
  opts: DbOption = {},
): StoredFundingApplication[] {
  const db = open(opts);
  const rows = filter.stage
    ? (db.prepare(`${APP_SELECT} WHERE a.stage = ? ORDER BY COALESCE(a.follow_up_at, '9999'), a.id`).all(filter.stage) as unknown as RawApplicationRow[])
    : (db.prepare(`${APP_SELECT} ORDER BY COALESCE(a.follow_up_at, '9999'), a.id`).all() as unknown as RawApplicationRow[]);
  return rows.map((r) => hydrateApplication(db, r));
}

const STATUS_SCORE: Record<FundingOpportunityStatus, number> = {
  open: 22,
  rolling: 20,
  upcoming: 10,
  paused: 3,
  closed: 0,
};

const ODDS_SCORE: Record<FundingOddsRating, number> = {
  "very-high": 22,
  high: 18,
  medium: 13,
  "med-low": 8,
  low: 4,
};

const EFFORT_SCORE: Record<FundingEffortRating, number> = {
  low: 16,
  "low-med": 13,
  medium: 10,
  "med-high": 6,
  high: 3,
};

// Loads the profile, prerequisites and pursuits once and returns the scorer
// shared by suggestFundingOptions (all opportunities) and
// getFundingOpportunity (just one).
function createEvaluator(
  db: ReturnType<typeof open>,
  goal: FundingGoal,
): (opp: StoredFundingOpportunity) => FundingRecommendation {
  const profile = getFundingProfile({ db });
  const prereqs = listFundingPrereqs({ db });
  const prereqByCode = new Map(prereqs.map((p) => [p.code, p]));
  const apps = listFundingApplications({}, { db });
  const appByOppId = new Map(apps.map((a) => [a.opportunityId, a]));

  const profileTrackIds = new Set((profile?.tracks ?? []).map((t) => t.id.toLowerCase()));
  const profileState = profile?.state?.trim().toLowerCase() ?? null;
  const profileCity = profile?.city?.trim().toLowerCase() ?? null;

  return (opp) => {
    const reasons: string[] = [];
    const warnings: string[] = [];

    let score = STATUS_SCORE[opp.status];
    if (opp.status === "open" || opp.status === "rolling") {
      reasons.push(`Currently ${opp.status}`);
    } else {
      warnings.push(`Program status is ${opp.status}`);
    }

    score += opp.oddsRating ? ODDS_SCORE[opp.oddsRating] : 10;
    score += opp.effortRating ? EFFORT_SCORE[opp.effortRating] : 8;

    // Track alignment
    const matchedTracks = profileTrackIds.size
      ? opp.tracks.filter((t) => profileTrackIds.has(t.toLowerCase()))
      : opp.tracks;
    if (matchedTracks.length > 0) {
      score += Math.min(18, 10 + matchedTracks.length * 4);
      reasons.push(`Matches tracks: ${matchedTracks.join(", ")}`);
    }

    // Jurisdiction / region alignment
    const regionLower = opp.region?.toLowerCase() ?? "";
    if (opp.jurisdiction === "federal") {
      score += 8;
    } else if (profileState && regionLower.includes(profileState)) {
      score += 12;
      reasons.push(`Local/state alignment (${opp.region})`);
    } else if (profileCity && regionLower.includes(profileCity)) {
      score += 12;
      reasons.push(`City alignment (${opp.region})`);
    }

    // Goal-specific bonus
    if (goal === "fastest-cash") {
      if (opp.kind === "loan" || opp.kind === "tax-credit" || opp.kind === "govcon-support") score += 14;
      if (opp.effortRating === "low" || opp.effortRating === "low-med") score += 8;
    } else if (goal === "non-dilutive") {
      if (opp.kind === "grant" || opp.kind === "match-grant" || opp.kind === "tax-credit") score += 16;
      if (opp.kind === "loan" || opp.kind === "accelerator") score -= 10;
    } else if (goal === "equipment-capex") {
      if (opp.kind === "loan" || opp.kind === "tax-credit" || opp.kind === "grant") score += 12;
    } else if (goal === "rd-stack") {
      if (opp.kind === "grant" || opp.kind === "match-grant" || opp.kind === "tax-credit") score += 14;
      if (opp.stackingNotes) score += 6;
    } else if (goal === "govcon") {
      if (opp.kind === "govcon-support" || opp.kind === "contract") score += 18;
    }

    // Prerequisite readiness
    const missingPrereqs: FundingRecommendation["missingPrereqs"] = [];
    let readyCount = 0;
    for (const code of opp.requiredPrereqs) {
      const found = prereqByCode.get(code.toLowerCase());
      if (found?.status === "ready") {
        readyCount += 1;
      } else {
        missingPrereqs.push({
          code,
          title: found?.title ?? code,
          status: found?.status ?? "missing",
        });
      }
    }
    const readinessPct =
      opp.requiredPrereqs.length === 0
        ? 100
        : Math.round((readyCount / opp.requiredPrereqs.length) * 100);
    if (readinessPct === 100 && opp.requiredPrereqs.length > 0) {
      score += 6;
      reasons.push("All prerequisites ready");
    } else if (missingPrereqs.length > 0) {
      warnings.push(`Needs ${missingPrereqs.length} prerequisite(s): ${missingPrereqs.map((m) => m.code).join(", ")}`);
    }

    // Match cash check
    const estimatedCashMatch =
      opp.maxAmount && opp.matchPct && opp.matchPct > 0
        ? Math.round((opp.maxAmount * opp.matchPct) / 100)
        : null;
    if (
      estimatedCashMatch !== null &&
      profile?.availableMatchCash !== null &&
      profile?.availableMatchCash !== undefined &&
      estimatedCashMatch > profile.availableMatchCash
    ) {
      score -= 6;
      warnings.push(
        `Full-cap match (~$${estimatedCashMatch.toLocaleString()}) exceeds available match cash ($${profile.availableMatchCash.toLocaleString()}) — consider smaller request or bridge loan`,
      );
    }

    if (opp.watchouts) {
      warnings.push(opp.watchouts);
    }

    if (opp.fitOverride !== null) {
      score = opp.fitOverride;
    }

    const clamped = Math.max(0, Math.min(100, Math.round(score)));
    const app = appByOppId.get(opp.id);

    return {
      opportunity: opp,
      fitScore: clamped,
      readinessPct,
      matchedTracks,
      missingPrereqs,
      estimatedCashMatch,
      reasons,
      warnings,
      applicationStage: app?.stage ?? null,
    };
  };
}

export function suggestFundingOptions(
  params: {
    goal?: FundingGoal;
    track?: string;
    jurisdiction?: FundingJurisdiction;
    includeClosed?: boolean;
    limit?: number;
  } = {},
  opts: DbOption = {},
): FundingSuggestionsResult {
  const db = open(opts);
  const goal: FundingGoal = params.goal ?? "all";
  const profile = getFundingProfile({ db });
  const prereqs = listFundingPrereqs({ db });

  const opportunities = listFundingOpportunities(
    {
      jurisdiction: params.jurisdiction,
      track: params.track,
      includeClosed: params.includeClosed ?? false,
    },
    { db },
  );

  const isSetAside = (o: StoredFundingOpportunity) => o.decision?.decision === "parked" || o.decision?.decision === "passed";
  const scored = opportunities.filter((o) => !isSetAside(o)).map(createEvaluator(db, goal));

  scored.sort((a, b) => b.fitScore - a.fitScore || (b.opportunity.maxAmount ?? 0) - (a.opportunity.maxAmount ?? 0));
  const limit = params.limit ?? 15;

  return {
    goal,
    profileConfigured: Boolean(profile),
    totalConsidered: opportunities.length,
    readyPrereqCount: prereqs.filter((p) => p.status === "ready").length,
    totalPrereqCount: prereqs.length,
    recommendations: scored.slice(0, limit),
    setAside: opportunities.filter(isSetAside).map((o) => ({
      slug: o.slug,
      title: o.title,
      decision: o.decision!.decision,
      summary: o.decision!.summary,
      revisitWhen: o.decision!.revisitWhen,
      decidedAt: o.decision!.decidedAt,
    })),
  };
}
