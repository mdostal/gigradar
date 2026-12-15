// Active engagements, versioned contracts, contract obligations, retainer
// time entries, and invoice ledger (PANT-2594).
//
// Like episodes.ts and people.ts, this module owns its SQLite tables, creates
// them idempotently on first use, and is the only place that writes raw SQL
// against them. Domain logic (bracket compilation, PDF rendering, drift
// detection) lives in src/lib/contracts/.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const ENGAGEMENT_STATUSES = [
  "prospect",
  "active",
  "month_to_month",
  "paused",
  "ended",
] as const;
export type EngagementStatus = (typeof ENGAGEMENT_STATUSES)[number];

export const BILLING_CADENCES = [
  "monthly",
  "biweekly",
  "milestone",
  "hourly",
  "fixed",
] as const;
export type BillingCadence = (typeof BILLING_CADENCES)[number];

export const CONTRACT_KINDS = [
  "msa",
  "sow",
  "retainer_continuation",
  "change_order",
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];

export const CONTRACT_STATUSES = [
  "draft",
  "review",
  "sent",
  "viewed",
  "signed",
  "superseded",
] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];

export const OBLIGATION_KINDS = [
  "review",
  "testimonial",
  "case_study",
  "referrals",
  "logo_rights",
  "milestone",
  "other",
] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];

export const OBLIGATION_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "waived",
  "overdue",
] as const;
export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];

export const TIME_ENTRY_CATEGORIES = [
  "maintenance",
  "bugfix",
  "feature",
  "advisory",
  "other",
] as const;
export type TimeEntryCategory = (typeof TIME_ENTRY_CATEGORIES)[number];

export const BILLABLE_MODES = [
  "included",
  "change_order",
  "overage",
] as const;
export type BillableMode = (typeof BILLABLE_MODES)[number];

export const INVOICE_STATUSES = [
  "draft",
  "sent",
  "viewed",
  "paid",
  "overdue",
  "void",
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const INVOICE_PROVIDERS = [
  "stripe",
  "wave",
  "manual",
] as const;
export type InvoiceProvider = (typeof INVOICE_PROVIDERS)[number];

export const ENGAGEMENT_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS engagements (
     id                 TEXT PRIMARY KEY,
     client_name        TEXT NOT NULL,
     rolodex_ids        TEXT NOT NULL DEFAULT '[]',
     gig_key            TEXT,
     status             TEXT NOT NULL DEFAULT 'prospect'
                          CHECK (status IN ('prospect', 'active', 'month_to_month', 'paused', 'ended')),
     billing_cadence    TEXT NOT NULL DEFAULT 'monthly'
                          CHECK (billing_cadence IN ('monthly', 'biweekly', 'milestone', 'hourly', 'fixed')),
     billing_day        INTEGER CHECK (billing_day IS NULL OR (billing_day >= 1 AND billing_day <= 31)),
     monthly_fee_cents  INTEGER NOT NULL DEFAULT 0,
     monthly_hours_cap  REAL,
     notice_days        INTEGER NOT NULL DEFAULT 30,
     repo_links         TEXT NOT NULL DEFAULT '[]',
     drive_links        TEXT NOT NULL DEFAULT '[]',
     notes              TEXT,
     created_at         TEXT NOT NULL,
     updated_at         TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS engagements_status_idx ON engagements (status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS engagements_gig_key_idx ON engagements (gig_key)`,

  `CREATE TABLE IF NOT EXISTS contracts (
     id                  TEXT PRIMARY KEY,
     engagement_id       TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
     parent_contract_id  TEXT REFERENCES contracts(id) ON DELETE SET NULL,
     kind                TEXT NOT NULL
                           CHECK (kind IN ('msa', 'sow', 'retainer_continuation', 'change_order')),
     version             INTEGER NOT NULL DEFAULT 1,
     status              TEXT NOT NULL DEFAULT 'draft'
                           CHECK (status IN ('draft', 'review', 'sent', 'viewed', 'signed', 'superseded')),
     title               TEXT NOT NULL,
     template_id         TEXT,
     brackets_json       TEXT NOT NULL DEFAULT '{}',
     source_md_path      TEXT,
     source_md           TEXT,
     rendered_pdf_path   TEXT,
     signed_pdf_path     TEXT,
     esign_provider      TEXT,
     esign_envelope_id   TEXT,
     monthly_fee_cents   INTEGER,
     monthly_hours_cap   REAL,
     effective_date      TEXT,
     expires_at          TEXT,
     signed_at           TEXT,
     created_at          TEXT NOT NULL,
     updated_at          TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS contracts_engagement_idx ON contracts (engagement_id, kind, version)`,
  `CREATE INDEX IF NOT EXISTS contracts_status_idx ON contracts (status, updated_at)`,

  `CREATE TABLE IF NOT EXISTS contract_obligations (
     id            TEXT PRIMARY KEY,
     contract_id   TEXT NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
     kind          TEXT NOT NULL
                     CHECK (kind IN ('review', 'testimonial', 'case_study', 'referrals', 'logo_rights', 'milestone', 'other')),
     description   TEXT NOT NULL DEFAULT '',
     due_date      TEXT,
     status        TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'in_progress', 'completed', 'waived', 'overdue')),
     evidence_url  TEXT,
     completed_at  TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS contract_obligations_contract_idx ON contract_obligations (contract_id, status)`,

  `CREATE TABLE IF NOT EXISTS time_entries (
     id             TEXT PRIMARY KEY,
     engagement_id  TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
     period_ym      TEXT NOT NULL,
     hours          REAL NOT NULL CHECK (hours >= 0),
     category       TEXT NOT NULL DEFAULT 'maintenance'
                      CHECK (category IN ('maintenance', 'bugfix', 'feature', 'advisory', 'other')),
     billable_mode  TEXT NOT NULL DEFAULT 'included'
                      CHECK (billable_mode IN ('included', 'change_order', 'overage')),
     summary        TEXT NOT NULL DEFAULT '',
     source         TEXT,
     logged_at      TEXT NOT NULL,
     created_at     TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS time_entries_engagement_period_idx ON time_entries (engagement_id, period_ym)`,

  `CREATE TABLE IF NOT EXISTS invoices (
     id              TEXT PRIMARY KEY,
     engagement_id   TEXT NOT NULL REFERENCES engagements(id) ON DELETE CASCADE,
     contract_id     TEXT REFERENCES contracts(id) ON DELETE SET NULL,
     invoice_number  TEXT NOT NULL,
     period_ym       TEXT NOT NULL,
     amount_cents    INTEGER NOT NULL,
     status          TEXT NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'sent', 'viewed', 'paid', 'overdue', 'void')),
     provider        TEXT NOT NULL DEFAULT 'manual'
                       CHECK (provider IN ('stripe', 'wave', 'manual')),
     external_id     TEXT,
     payment_url     TEXT,
     issued_at       TEXT,
     due_at          TEXT,
     paid_at         TEXT,
     drift_flags     TEXT NOT NULL DEFAULT '[]',
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS invoices_engagement_period_idx ON invoices (engagement_id, period_ym)`,
  `CREATE INDEX IF NOT EXISTS invoices_status_idx ON invoices (status, due_at)`,
];

const ready = new WeakSet<DatabaseSync>();

/** Creates the engagements, contracts, obligations, time_entries, and invoices tables if absent. Idempotent. */
export function ensureEngagementSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  withTransaction(db, () => {
    for (const statement of ENGAGEMENT_SCHEMA_STATEMENTS) {
      db.prepare(statement).run();
    }
  });
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureEngagementSchema(db);
  return db;
}

type WriteOpts = DbOption & { now?: string };

function parseJsonArray<T = string>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Engagements
// ---------------------------------------------------------------------------

export interface EngagementInput {
  id?: string;
  clientName: string;
  rolodexIds?: string[];
  gigKey?: string | null;
  status?: EngagementStatus;
  billingCadence?: BillingCadence;
  billingDay?: number | null;
  monthlyFeeCents?: number;
  monthlyHoursCap?: number | null;
  noticeDays?: number;
  repoLinks?: string[];
  driveLinks?: string[];
  notes?: string | null;
}

export interface StoredEngagement {
  id: string;
  clientName: string;
  rolodexIds: string[];
  gigKey: string | null;
  status: EngagementStatus;
  billingCadence: BillingCadence;
  billingDay: number | null;
  monthlyFeeCents: number;
  monthlyHoursCap: number | null;
  noticeDays: number;
  repoLinks: string[];
  driveLinks: string[];
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

type EngagementRow = {
  id: string;
  client_name: string;
  rolodex_ids: string;
  gig_key: string | null;
  status: EngagementStatus;
  billing_cadence: BillingCadence;
  billing_day: number | null;
  monthly_fee_cents: number;
  monthly_hours_cap: number | null;
  notice_days: number;
  repo_links: string;
  drive_links: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

function rowToEngagement(row: EngagementRow): StoredEngagement {
  return {
    id: row.id,
    clientName: row.client_name,
    rolodexIds: parseJsonArray<string>(row.rolodex_ids),
    gigKey: row.gig_key,
    status: row.status,
    billingCadence: row.billing_cadence,
    billingDay: row.billing_day,
    monthlyFeeCents: row.monthly_fee_cents,
    monthlyHoursCap: row.monthly_hours_cap,
    noticeDays: row.notice_days,
    repoLinks: parseJsonArray<string>(row.repo_links),
    driveLinks: parseJsonArray<string>(row.drive_links),
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertEngagement(input: EngagementInput, opts: WriteOpts = {}): StoredEngagement {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? `eng_${randomUUID()}`;
  const existing = db.prepare("SELECT * FROM engagements WHERE id = ?").get(id) as EngagementRow | undefined;

  if (existing) {
    db.prepare(
      `UPDATE engagements SET
         client_name = ?,
         rolodex_ids = ?,
         gig_key = ?,
         status = ?,
         billing_cadence = ?,
         billing_day = ?,
         monthly_fee_cents = ?,
         monthly_hours_cap = ?,
         notice_days = ?,
         repo_links = ?,
         drive_links = ?,
         notes = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      input.clientName,
      JSON.stringify(input.rolodexIds ?? parseJsonArray<string>(existing.rolodex_ids)),
      input.gigKey !== undefined ? input.gigKey : existing.gig_key,
      input.status ?? existing.status,
      input.billingCadence ?? existing.billing_cadence,
      input.billingDay !== undefined ? input.billingDay : existing.billing_day,
      input.monthlyFeeCents ?? existing.monthly_fee_cents,
      input.monthlyHoursCap !== undefined ? input.monthlyHoursCap : existing.monthly_hours_cap,
      input.noticeDays ?? existing.notice_days,
      JSON.stringify(input.repoLinks ?? parseJsonArray<string>(existing.repo_links)),
      JSON.stringify(input.driveLinks ?? parseJsonArray<string>(existing.drive_links)),
      input.notes !== undefined ? input.notes : existing.notes,
      now,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO engagements (
         id, client_name, rolodex_ids, gig_key, status, billing_cadence,
         billing_day, monthly_fee_cents, monthly_hours_cap, notice_days,
         repo_links, drive_links, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.clientName,
      JSON.stringify(input.rolodexIds ?? []),
      input.gigKey ?? null,
      input.status ?? "prospect",
      input.billingCadence ?? "monthly",
      input.billingDay ?? null,
      input.monthlyFeeCents ?? 0,
      input.monthlyHoursCap ?? null,
      input.noticeDays ?? 30,
      JSON.stringify(input.repoLinks ?? []),
      JSON.stringify(input.driveLinks ?? []),
      input.notes ?? null,
      now,
      now,
    );
  }

  return getEngagement(id, opts)!;
}

export function getEngagement(id: string, opts: DbOption = {}): StoredEngagement | null {
  const db = open(opts);
  const row = db.prepare("SELECT * FROM engagements WHERE id = ?").get(id) as EngagementRow | undefined;
  return row ? rowToEngagement(row) : null;
}

export interface EngagementFilter {
  status?: EngagementStatus | EngagementStatus[];
  gigKey?: string;
}

export function listEngagements(filter: EngagementFilter = {}, opts: DbOption = {}): StoredEngagement[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }
  if (filter.gigKey) {
    clauses.push("gig_key = ?");
    params.push(filter.gigKey);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM engagements ${where} ORDER BY updated_at DESC, id ASC`)
    .all(...params) as EngagementRow[];
  return rows.map(rowToEngagement);
}

export function updateEngagementStatus(
  id: string,
  status: EngagementStatus,
  opts: WriteOpts = {},
): StoredEngagement | null {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  db.prepare("UPDATE engagements SET status = ?, updated_at = ? WHERE id = ?").run(status, now, id);
  return getEngagement(id, opts);
}

export function deleteEngagement(id: string, opts: DbOption = {}): boolean {
  const db = open(opts);
  const res = db.prepare("DELETE FROM engagements WHERE id = ?").run(id);
  return Number(res.changes) > 0;
}

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export interface ContractInput {
  id?: string;
  engagementId: string;
  parentContractId?: string | null;
  kind: ContractKind;
  version?: number;
  status?: ContractStatus;
  title: string;
  templateId?: string | null;
  brackets?: Record<string, unknown>;
  sourceMdPath?: string | null;
  sourceMd?: string | null;
  renderedPdfPath?: string | null;
  signedPdfPath?: string | null;
  esignProvider?: string | null;
  esignEnvelopeId?: string | null;
  monthlyFeeCents?: number | null;
  monthlyHoursCap?: number | null;
  effectiveDate?: string | null;
  expiresAt?: string | null;
  signedAt?: string | null;
}

export interface StoredContract {
  id: string;
  engagementId: string;
  parentContractId: string | null;
  kind: ContractKind;
  version: number;
  status: ContractStatus;
  title: string;
  templateId: string | null;
  brackets: Record<string, unknown>;
  sourceMdPath: string | null;
  sourceMd: string | null;
  renderedPdfPath: string | null;
  signedPdfPath: string | null;
  esignProvider: string | null;
  esignEnvelopeId: string | null;
  monthlyFeeCents: number | null;
  monthlyHoursCap: number | null;
  effectiveDate: string | null;
  expiresAt: string | null;
  signedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type ContractRow = {
  id: string;
  engagement_id: string;
  parent_contract_id: string | null;
  kind: ContractKind;
  version: number;
  status: ContractStatus;
  title: string;
  template_id: string | null;
  brackets_json: string;
  source_md_path: string | null;
  source_md: string | null;
  rendered_pdf_path: string | null;
  signed_pdf_path: string | null;
  esign_provider: string | null;
  esign_envelope_id: string | null;
  monthly_fee_cents: number | null;
  monthly_hours_cap: number | null;
  effective_date: string | null;
  expires_at: string | null;
  signed_at: string | null;
  created_at: string;
  updated_at: string;
};

function rowToContract(row: ContractRow): StoredContract {
  return {
    id: row.id,
    engagementId: row.engagement_id,
    parentContractId: row.parent_contract_id,
    kind: row.kind,
    version: row.version,
    status: row.status,
    title: row.title,
    templateId: row.template_id,
    brackets: parseJsonObject(row.brackets_json),
    sourceMdPath: row.source_md_path,
    sourceMd: row.source_md,
    renderedPdfPath: row.rendered_pdf_path,
    signedPdfPath: row.signed_pdf_path,
    esignProvider: row.esign_provider,
    esignEnvelopeId: row.esign_envelope_id,
    monthlyFeeCents: row.monthly_fee_cents,
    monthlyHoursCap: row.monthly_hours_cap,
    effectiveDate: row.effective_date,
    expiresAt: row.expires_at,
    signedAt: row.signed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createContract(input: ContractInput, opts: WriteOpts = {}): StoredContract {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? `ctr_${randomUUID()}`;

  let version = input.version;
  if (version === undefined) {
    const maxRow = db
      .prepare("SELECT MAX(version) AS max_ver FROM contracts WHERE engagement_id = ? AND kind = ?")
      .get(input.engagementId, input.kind) as { max_ver: number | null } | undefined;
    version = (maxRow?.max_ver ?? 0) + 1;
  }

  db.prepare(
    `INSERT INTO contracts (
       id, engagement_id, parent_contract_id, kind, version, status, title,
       template_id, brackets_json, source_md_path, source_md, rendered_pdf_path,
       signed_pdf_path, esign_provider, esign_envelope_id, monthly_fee_cents,
       monthly_hours_cap, effective_date, expires_at, signed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.engagementId,
    input.parentContractId ?? null,
    input.kind,
    version,
    input.status ?? "draft",
    input.title,
    input.templateId ?? null,
    JSON.stringify(input.brackets ?? {}),
    input.sourceMdPath ?? null,
    input.sourceMd ?? null,
    input.renderedPdfPath ?? null,
    input.signedPdfPath ?? null,
    input.esignProvider ?? null,
    input.esignEnvelopeId ?? null,
    input.monthlyFeeCents ?? null,
    input.monthlyHoursCap ?? null,
    input.effectiveDate ?? null,
    input.expiresAt ?? null,
    input.signedAt ?? null,
    now,
    now,
  );

  return getContract(id, opts)!;
}

export function getContract(id: string, opts: DbOption = {}): StoredContract | null {
  const db = open(opts);
  const row = db.prepare("SELECT * FROM contracts WHERE id = ?").get(id) as ContractRow | undefined;
  return row ? rowToContract(row) : null;
}

export interface ContractFilter {
  engagementId?: string;
  kind?: ContractKind;
  status?: ContractStatus | ContractStatus[];
}

export function listContracts(filter: ContractFilter = {}, opts: DbOption = {}): StoredContract[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (filter.engagementId) {
    clauses.push("engagement_id = ?");
    params.push(filter.engagementId);
  }
  if (filter.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM contracts ${where} ORDER BY version DESC, updated_at DESC, id ASC`)
    .all(...params) as ContractRow[];
  return rows.map(rowToContract);
}

export interface ContractPatch {
  status?: ContractStatus;
  title?: string;
  brackets?: Record<string, unknown>;
  sourceMdPath?: string | null;
  sourceMd?: string | null;
  renderedPdfPath?: string | null;
  signedPdfPath?: string | null;
  esignProvider?: string | null;
  esignEnvelopeId?: string | null;
  monthlyFeeCents?: number | null;
  monthlyHoursCap?: number | null;
  effectiveDate?: string | null;
  expiresAt?: string | null;
  signedAt?: string | null;
}

export function updateContract(id: string, patch: ContractPatch, opts: WriteOpts = {}): StoredContract | null {
  const db = open(opts);
  const existing = db.prepare("SELECT * FROM contracts WHERE id = ?").get(id) as ContractRow | undefined;
  if (!existing) return null;

  const now = opts.now ?? new Date().toISOString();
  db.prepare(
    `UPDATE contracts SET
       status = ?,
       title = ?,
       brackets_json = ?,
       source_md_path = ?,
       source_md = ?,
       rendered_pdf_path = ?,
       signed_pdf_path = ?,
       esign_provider = ?,
       esign_envelope_id = ?,
       monthly_fee_cents = ?,
       monthly_hours_cap = ?,
       effective_date = ?,
       expires_at = ?,
       signed_at = ?,
       updated_at = ?
     WHERE id = ?`,
  ).run(
    patch.status ?? existing.status,
    patch.title ?? existing.title,
    patch.brackets !== undefined ? JSON.stringify(patch.brackets) : existing.brackets_json,
    patch.sourceMdPath !== undefined ? patch.sourceMdPath : existing.source_md_path,
    patch.sourceMd !== undefined ? patch.sourceMd : existing.source_md,
    patch.renderedPdfPath !== undefined ? patch.renderedPdfPath : existing.rendered_pdf_path,
    patch.signedPdfPath !== undefined ? patch.signedPdfPath : existing.signed_pdf_path,
    patch.esignProvider !== undefined ? patch.esignProvider : existing.esign_provider,
    patch.esignEnvelopeId !== undefined ? patch.esignEnvelopeId : existing.esign_envelope_id,
    patch.monthlyFeeCents !== undefined ? patch.monthlyFeeCents : existing.monthly_fee_cents,
    patch.monthlyHoursCap !== undefined ? patch.monthlyHoursCap : existing.monthly_hours_cap,
    patch.effectiveDate !== undefined ? patch.effectiveDate : existing.effective_date,
    patch.expiresAt !== undefined ? patch.expiresAt : existing.expires_at,
    patch.signedAt !== undefined ? patch.signedAt : existing.signed_at,
    now,
    id,
  );

  return getContract(id, opts);
}

// ---------------------------------------------------------------------------
// Contract Obligations
// ---------------------------------------------------------------------------

export interface ContractObligationInput {
  id?: string;
  contractId: string;
  kind: ObligationKind;
  description?: string;
  dueDate?: string | null;
  status?: ObligationStatus;
  evidenceUrl?: string | null;
  completedAt?: string | null;
}

export interface StoredContractObligation {
  id: string;
  contractId: string;
  kind: ObligationKind;
  description: string;
  dueDate: string | null;
  status: ObligationStatus;
  evidenceUrl: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type ObligationRow = {
  id: string;
  contract_id: string;
  kind: ObligationKind;
  description: string;
  due_date: string | null;
  status: ObligationStatus;
  evidence_url: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
};

function rowToObligation(row: ObligationRow): StoredContractObligation {
  return {
    id: row.id,
    contractId: row.contract_id,
    kind: row.kind,
    description: row.description,
    dueDate: row.due_date,
    status: row.status,
    evidenceUrl: row.evidence_url,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createContractObligation(
  input: ContractObligationInput,
  opts: WriteOpts = {},
): StoredContractObligation {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? `obl_${randomUUID()}`;

  db.prepare(
    `INSERT INTO contract_obligations (
       id, contract_id, kind, description, due_date, status, evidence_url,
       completed_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.contractId,
    input.kind,
    input.description ?? "",
    input.dueDate ?? null,
    input.status ?? "pending",
    input.evidenceUrl ?? null,
    input.completedAt ?? null,
    now,
    now,
  );

  return getContractObligation(id, opts)!;
}

export function getContractObligation(id: string, opts: DbOption = {}): StoredContractObligation | null {
  const db = open(opts);
  const row = db
    .prepare("SELECT * FROM contract_obligations WHERE id = ?")
    .get(id) as ObligationRow | undefined;
  return row ? rowToObligation(row) : null;
}

export function listContractObligations(
  filter: { contractId?: string; engagementId?: string; status?: ObligationStatus } = {},
  opts: DbOption = {},
): StoredContractObligation[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: string[] = [];

  if (filter.contractId) {
    clauses.push("o.contract_id = ?");
    params.push(filter.contractId);
  }
  if (filter.engagementId) {
    clauses.push("c.engagement_id = ?");
    params.push(filter.engagementId);
  }
  if (filter.status) {
    clauses.push("o.status = ?");
    params.push(filter.status);
  }

  const join = filter.engagementId ? "JOIN contracts c ON c.id = o.contract_id" : "";
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT o.* FROM contract_obligations o ${join} ${where} ORDER BY o.due_date ASC, o.id ASC`)
    .all(...params) as ObligationRow[];
  return rows.map(rowToObligation);
}

export function updateContractObligation(
  id: string,
  patch: {
    status?: ObligationStatus;
    dueDate?: string | null;
    evidenceUrl?: string | null;
    completedAt?: string | null;
    description?: string;
  },
  opts: WriteOpts = {},
): StoredContractObligation | null {
  const db = open(opts);
  const existing = db
    .prepare("SELECT * FROM contract_obligations WHERE id = ?")
    .get(id) as ObligationRow | undefined;
  if (!existing) return null;

  const now = opts.now ?? new Date().toISOString();
  const nextStatus = patch.status ?? existing.status;
  const nextCompletedAt =
    patch.completedAt !== undefined
      ? patch.completedAt
      : nextStatus === "completed" && !existing.completed_at
        ? now
        : existing.completed_at;

  db.prepare(
    `UPDATE contract_obligations SET
       status = ?,
       due_date = ?,
       evidence_url = ?,
       completed_at = ?,
       description = ?,
       updated_at = ?
     WHERE id = ?`,
  ).run(
    nextStatus,
    patch.dueDate !== undefined ? patch.dueDate : existing.due_date,
    patch.evidenceUrl !== undefined ? patch.evidenceUrl : existing.evidence_url,
    nextCompletedAt,
    patch.description ?? existing.description,
    now,
    id,
  );

  return getContractObligation(id, opts);
}

// ---------------------------------------------------------------------------
// Time Entries & Retainer Burn
// ---------------------------------------------------------------------------

export interface TimeEntryInput {
  id?: string;
  engagementId: string;
  periodYm: string;
  hours: number;
  category?: TimeEntryCategory;
  billableMode?: BillableMode;
  summary?: string;
  source?: string | null;
  loggedAt?: string;
}

export interface StoredTimeEntry {
  id: string;
  engagementId: string;
  periodYm: string;
  hours: number;
  category: TimeEntryCategory;
  billableMode: BillableMode;
  summary: string;
  source: string | null;
  loggedAt: string;
  createdAt: string;
}

type TimeEntryRow = {
  id: string;
  engagement_id: string;
  period_ym: string;
  hours: number;
  category: TimeEntryCategory;
  billable_mode: BillableMode;
  summary: string;
  source: string | null;
  logged_at: string;
  created_at: string;
};

function rowToTimeEntry(row: TimeEntryRow): StoredTimeEntry {
  return {
    id: row.id,
    engagementId: row.engagement_id,
    periodYm: row.period_ym,
    hours: row.hours,
    category: row.category,
    billableMode: row.billable_mode,
    summary: row.summary,
    source: row.source,
    loggedAt: row.logged_at,
    createdAt: row.created_at,
  };
}

export function logTimeEntry(input: TimeEntryInput, opts: WriteOpts = {}): StoredTimeEntry {
  if (!/^\d{4}-\d{2}$/.test(input.periodYm)) {
    throw new Error(`Invalid periodYm "${input.periodYm}": expected YYYY-MM`);
  }
  if (!Number.isFinite(input.hours) || input.hours < 0) {
    throw new Error(`Invalid hours "${input.hours}": must be a non-negative number`);
  }

  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? `tim_${randomUUID()}`;

  db.prepare(
    `INSERT INTO time_entries (
       id, engagement_id, period_ym, hours, category, billable_mode,
       summary, source, logged_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.engagementId,
    input.periodYm,
    input.hours,
    input.category ?? "maintenance",
    input.billableMode ?? "included",
    input.summary ?? "",
    input.source ?? "manual",
    input.loggedAt ?? now,
    now,
  );

  const row = db.prepare("SELECT * FROM time_entries WHERE id = ?").get(id) as TimeEntryRow;
  return rowToTimeEntry(row);
}

export function listTimeEntries(
  filter: { engagementId?: string; periodYm?: string } = {},
  opts: DbOption = {},
): StoredTimeEntry[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: string[] = [];

  if (filter.engagementId) {
    clauses.push("engagement_id = ?");
    params.push(filter.engagementId);
  }
  if (filter.periodYm) {
    clauses.push("period_ym = ?");
    params.push(filter.periodYm);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM time_entries ${where} ORDER BY logged_at DESC, id ASC`)
    .all(...params) as TimeEntryRow[];
  return rows.map(rowToTimeEntry);
}

export type RetainerWarningLevel = "none" | "warning_75" | "critical_95" | "over_cap";

export interface RetainerBurnSummary {
  engagementId: string;
  periodYm: string;
  includedHours: number;
  changeOrderHours: number;
  overageHours: number;
  totalHours: number;
  monthlyHoursCap: number | null;
  percentUsed: number | null;
  remainingHours: number | null;
  warningLevel: RetainerWarningLevel;
}

export function getRetainerBurn(
  engagementId: string,
  periodYm: string,
  opts: DbOption = {},
): RetainerBurnSummary {
  const db = open(opts);
  const engagement = getEngagement(engagementId, opts);
  const rows = db
    .prepare(
      `SELECT billable_mode, SUM(hours) AS total
       FROM time_entries
       WHERE engagement_id = ? AND period_ym = ?
       GROUP BY billable_mode`,
    )
    .all(engagementId, periodYm) as Array<{ billable_mode: BillableMode; total: number }>;

  let includedHours = 0;
  let changeOrderHours = 0;
  let overageHours = 0;
  for (const r of rows) {
    if (r.billable_mode === "included") includedHours = r.total;
    else if (r.billable_mode === "change_order") changeOrderHours = r.total;
    else if (r.billable_mode === "overage") overageHours = r.total;
  }

  const totalHours = includedHours + changeOrderHours + overageHours;
  const cap = engagement?.monthlyHoursCap ?? null;

  let percentUsed: number | null = null;
  let remainingHours: number | null = null;
  let warningLevel: RetainerWarningLevel = "none";

  if (cap !== null && cap > 0) {
    percentUsed = Math.round((includedHours / cap) * 10000) / 100;
    remainingHours = Math.round((cap - includedHours) * 100) / 100;
    if (includedHours > cap) {
      warningLevel = "over_cap";
    } else if (percentUsed >= 95) {
      warningLevel = "critical_95";
    } else if (percentUsed >= 75) {
      warningLevel = "warning_75";
    }
  }

  return {
    engagementId,
    periodYm,
    includedHours,
    changeOrderHours,
    overageHours,
    totalHours,
    monthlyHoursCap: cap,
    percentUsed,
    remainingHours,
    warningLevel,
  };
}

// ---------------------------------------------------------------------------
// Invoices
// ---------------------------------------------------------------------------

export interface StoredDriftFlag {
  code: string;
  severity: "info" | "warning" | "critical";
  message: string;
}

export interface InvoiceInput {
  id?: string;
  engagementId: string;
  contractId?: string | null;
  invoiceNumber: string;
  periodYm: string;
  amountCents: number;
  status?: InvoiceStatus;
  provider?: InvoiceProvider;
  externalId?: string | null;
  paymentUrl?: string | null;
  issuedAt?: string | null;
  dueAt?: string | null;
  paidAt?: string | null;
  driftFlags?: StoredDriftFlag[];
}

export interface StoredInvoice {
  id: string;
  engagementId: string;
  contractId: string | null;
  invoiceNumber: string;
  periodYm: string;
  amountCents: number;
  status: InvoiceStatus;
  provider: InvoiceProvider;
  externalId: string | null;
  paymentUrl: string | null;
  issuedAt: string | null;
  dueAt: string | null;
  paidAt: string | null;
  driftFlags: StoredDriftFlag[];
  createdAt: string;
  updatedAt: string;
}

type InvoiceRow = {
  id: string;
  engagement_id: string;
  contract_id: string | null;
  invoice_number: string;
  period_ym: string;
  amount_cents: number;
  status: InvoiceStatus;
  provider: InvoiceProvider;
  external_id: string | null;
  payment_url: string | null;
  issued_at: string | null;
  due_at: string | null;
  paid_at: string | null;
  drift_flags: string;
  created_at: string;
  updated_at: string;
};

function rowToInvoice(row: InvoiceRow): StoredInvoice {
  return {
    id: row.id,
    engagementId: row.engagement_id,
    contractId: row.contract_id,
    invoiceNumber: row.invoice_number,
    periodYm: row.period_ym,
    amountCents: row.amount_cents,
    status: row.status,
    provider: row.provider,
    externalId: row.external_id,
    paymentUrl: row.payment_url,
    issuedAt: row.issued_at,
    dueAt: row.due_at,
    paidAt: row.paid_at,
    driftFlags: parseJsonArray<StoredDriftFlag>(row.drift_flags),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function upsertInvoice(input: InvoiceInput, opts: WriteOpts = {}): StoredInvoice {
  if (!/^\d{4}-\d{2}$/.test(input.periodYm)) {
    throw new Error(`Invalid periodYm "${input.periodYm}": expected YYYY-MM`);
  }

  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? `inv_${randomUUID()}`;
  const existing = db.prepare("SELECT * FROM invoices WHERE id = ?").get(id) as InvoiceRow | undefined;

  if (existing) {
    db.prepare(
      `UPDATE invoices SET
         contract_id = ?,
         invoice_number = ?,
         period_ym = ?,
         amount_cents = ?,
         status = ?,
         provider = ?,
         external_id = ?,
         payment_url = ?,
         issued_at = ?,
         due_at = ?,
         paid_at = ?,
         drift_flags = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      input.contractId !== undefined ? input.contractId : existing.contract_id,
      input.invoiceNumber,
      input.periodYm,
      input.amountCents,
      input.status ?? existing.status,
      input.provider ?? existing.provider,
      input.externalId !== undefined ? input.externalId : existing.external_id,
      input.paymentUrl !== undefined ? input.paymentUrl : existing.payment_url,
      input.issuedAt !== undefined ? input.issuedAt : existing.issued_at,
      input.dueAt !== undefined ? input.dueAt : existing.due_at,
      input.paidAt !== undefined ? input.paidAt : existing.paid_at,
      input.driftFlags !== undefined ? JSON.stringify(input.driftFlags) : existing.drift_flags,
      now,
      id,
    );
  } else {
    db.prepare(
      `INSERT INTO invoices (
         id, engagement_id, contract_id, invoice_number, period_ym, amount_cents,
         status, provider, external_id, payment_url, issued_at, due_at, paid_at,
         drift_flags, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.engagementId,
      input.contractId ?? null,
      input.invoiceNumber,
      input.periodYm,
      input.amountCents,
      input.status ?? "draft",
      input.provider ?? "manual",
      input.externalId ?? null,
      input.paymentUrl ?? null,
      input.issuedAt ?? null,
      input.dueAt ?? null,
      input.paidAt ?? null,
      JSON.stringify(input.driftFlags ?? []),
      now,
      now,
    );
  }

  return getInvoice(id, opts)!;
}

export function getInvoice(id: string, opts: DbOption = {}): StoredInvoice | null {
  const db = open(opts);
  const row = db.prepare("SELECT * FROM invoices WHERE id = ?").get(id) as InvoiceRow | undefined;
  return row ? rowToInvoice(row) : null;
}

export function listInvoices(
  filter: { engagementId?: string; periodYm?: string; status?: InvoiceStatus | InvoiceStatus[] } = {},
  opts: DbOption = {},
): StoredInvoice[] {
  const db = open(opts);
  const clauses: string[] = [];
  const params: string[] = [];

  if (filter.engagementId) {
    clauses.push("engagement_id = ?");
    params.push(filter.engagementId);
  }
  if (filter.periodYm) {
    clauses.push("period_ym = ?");
    params.push(filter.periodYm);
  }
  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (statuses.length > 0) {
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT * FROM invoices ${where} ORDER BY period_ym DESC, updated_at DESC, id ASC`)
    .all(...params) as InvoiceRow[];
  return rows.map(rowToInvoice);
}

export function setInvoiceDriftFlags(
  id: string,
  driftFlags: StoredDriftFlag[],
  opts: WriteOpts = {},
): StoredInvoice | null {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  db.prepare("UPDATE invoices SET drift_flags = ?, updated_at = ? WHERE id = ?").run(
    JSON.stringify(driftFlags),
    now,
    id,
  );
  return getInvoice(id, opts);
}
