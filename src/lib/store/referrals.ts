// Refer out (#659): the people the owner may put forward for gigs they pass
// on, the gigs marked "refer out", what each employer allows, the note asking
// an employer about terms, and each introduction with its terms, date,
// outcome and fee.
//
// Like offers.ts, this module owns its tables, creates them on first use and
// is the only place that writes SQL against them. The rules (scoring, when a
// person may be shared) live in src/lib/referrals/.
//
// Everything here is the owner's personal data about other people. Removing
// a person deletes every row about them.
import type { DatabaseSync } from "node:sqlite";

import { canonicalCompanyKey } from "../apply/dedupe.js";
import { ReferralPersonSchema, type ReferralPersonInput } from "../referrals/schema.js";
import { getDb, withTransaction } from "./db.js";
import type { DbOption } from "./gigs.js";

export const REFER_OUT_REASONS = ["passed", "match-gap", "manual"] as const;
export type ReferOutReason = (typeof REFER_OUT_REASONS)[number];
export const EMPLOYER_STANCES = ["accepts", "refuses", "unknown"] as const;
export type EmployerStance = (typeof EMPLOYER_STANCES)[number];
export const INQUIRY_STATUSES = ["draft", "approved", "sent"] as const;
export type InquiryStatus = (typeof INQUIRY_STATUSES)[number];
export const INTRO_OUTCOMES = ["pending", "interviewing", "hired", "declined", "no-response"] as const;
export type IntroOutcome = (typeof INTRO_OUTCOMES)[number];
export const FEE_STATUSES = ["none", "agreed", "invoiced", "paid"] as const;
export type FeeStatus = (typeof FEE_STATUSES)[number];

export const REFERRALS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS referral_people (
     id           INTEGER PRIMARY KEY AUTOINCREMENT,
     name         TEXT NOT NULL,
     profile_json TEXT NOT NULL,
     consent_at   TEXT NOT NULL,
     consent_how  TEXT NOT NULL,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   ) STRICT`,
  `CREATE TABLE IF NOT EXISTS referral_gigs (
     gig_key   TEXT PRIMARY KEY,
     reason    TEXT NOT NULL CHECK (reason IN ('passed', 'match-gap', 'manual')),
     note      TEXT,
     marked_at TEXT NOT NULL
   ) STRICT`,
  `CREATE TABLE IF NOT EXISTS referral_employers (
     company_key  TEXT PRIMARY KEY,
     company_name TEXT NOT NULL,
     stance       TEXT NOT NULL CHECK (stance IN ('accepts', 'refuses', 'unknown')),
     terms        TEXT,
     evidence     TEXT,
     updated_at   TEXT NOT NULL
   ) STRICT`,
  `CREATE TABLE IF NOT EXISTS referral_inquiries (
     gig_key         TEXT PRIMARY KEY,
     draft           TEXT NOT NULL,
     status          TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'sent')),
     approved_at     TEXT,
     sent_at         TEXT,
     reply           TEXT CHECK (reply IS NULL OR reply IN ('accepts', 'refuses')),
     terms           TEXT,
     terms_agreed_at TEXT,
     updated_at      TEXT NOT NULL
   ) STRICT`,
  `CREATE TABLE IF NOT EXISTS referral_intros (
     gig_key          TEXT NOT NULL,
     person_id        INTEGER NOT NULL,
     role_consent_at  TEXT,
     role_consent_how TEXT,
     introduced_at    TEXT,
     outcome          TEXT NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending', 'interviewing', 'hired', 'declined', 'no-response')),
     fee_amount       REAL,
     fee_currency     TEXT,
     fee_status       TEXT NOT NULL DEFAULT 'none' CHECK (fee_status IN ('none', 'agreed', 'invoiced', 'paid')),
     note             TEXT,
     updated_at       TEXT NOT NULL,
     PRIMARY KEY (gig_key, person_id)
   ) STRICT`,
];

const ready = new WeakSet<DatabaseSync>();

export function ensureReferralsSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  for (const sql of REFERRALS_SCHEMA_STATEMENTS) db.exec(sql);
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureReferralsSchema(db);
  return db;
}

type Options = DbOption & { now?: string };
const stamp = (opts: Options) => opts.now ?? new Date().toISOString();

// ---- People ----------------------------------------------------------------

export interface ReferralPerson extends ReferralPersonInput {
  id: number;
  createdAt: string;
  updatedAt: string;
}

type PersonRow = { id: number; profile_json: string; created_at: string; updated_at: string };

function personFromRow(r: PersonRow): ReferralPerson {
  return { ...(JSON.parse(r.profile_json) as ReferralPersonInput), id: r.id, createdAt: r.created_at, updatedAt: r.updated_at };
}

/** Saves a person, new or replacing `id`. Refuses one without a recorded yes to being matched. */
export function saveReferralPerson(input: ReferralPersonInput & { id?: number }, opts: Options = {}): ReferralPerson {
  const { id, ...rest } = input;
  const parsed = ReferralPersonSchema.safeParse(rest);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "person"}: ${i.message}`).join("; ");
    throw new Error(`saveReferralPerson: ${problems}`);
  }
  const person = parsed.data;
  const db = open(opts);
  const now = stamp(opts);
  if (id !== undefined) {
    const changed = db
      .prepare("UPDATE referral_people SET name = ?, profile_json = ?, consent_at = ?, consent_how = ?, updated_at = ? WHERE id = ?")
      .run(person.name, JSON.stringify(person), person.consent.at, person.consent.how, now, id).changes;
    if (!changed) throw new Error(`saveReferralPerson: no person ${id}`);
    return getReferralPerson(id, { db })!;
  }
  const row = db
    .prepare(
      `INSERT INTO referral_people (name, profile_json, consent_at, consent_how, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(person.name, JSON.stringify(person), person.consent.at, person.consent.how, now, now) as { id: number };
  return getReferralPerson(row.id, { db })!;
}

export function getReferralPerson(id: number, opts: DbOption = {}): ReferralPerson | null {
  const row = open(opts).prepare("SELECT * FROM referral_people WHERE id = ?").get(id) as PersonRow | undefined;
  return row ? personFromRow(row) : null;
}

export function listReferralPeople(opts: DbOption = {}): ReferralPerson[] {
  return (open(opts).prepare("SELECT * FROM referral_people ORDER BY name, id").all() as PersonRow[]).map(personFromRow);
}

/** Removes a person and every introduction kept about them. */
export function removeReferralPerson(id: number, opts: DbOption = {}): boolean {
  const db = open(opts);
  return withTransaction(db, () => {
    db.prepare("DELETE FROM referral_intros WHERE person_id = ?").run(id);
    return db.prepare("DELETE FROM referral_people WHERE id = ?").run(id).changes > 0;
  });
}

// ---- Marked gigs -----------------------------------------------------------

export interface ReferOutMark {
  gigKey: string;
  reason: ReferOutReason;
  note: string | null;
  markedAt: string;
}

type MarkRow = { gig_key: string; reason: ReferOutReason; note: string | null; marked_at: string };
const markFromRow = (r: MarkRow): ReferOutMark => ({ gigKey: r.gig_key, reason: r.reason, note: r.note, markedAt: r.marked_at });

export function markReferOut(gigKey: string, reason: ReferOutReason, note: string | undefined, opts: Options = {}): ReferOutMark {
  const db = open(opts);
  db.prepare(
    `INSERT INTO referral_gigs (gig_key, reason, note, marked_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(gig_key) DO UPDATE SET reason = excluded.reason, note = excluded.note`,
  ).run(gigKey, reason, note ?? null, stamp(opts));
  return getReferOutMark(gigKey, { db })!;
}

export function getReferOutMark(gigKey: string, opts: DbOption = {}): ReferOutMark | null {
  const row = open(opts).prepare("SELECT * FROM referral_gigs WHERE gig_key = ?").get(gigKey) as MarkRow | undefined;
  return row ? markFromRow(row) : null;
}

export function listReferOutMarks(opts: DbOption = {}): ReferOutMark[] {
  return (open(opts).prepare("SELECT * FROM referral_gigs ORDER BY marked_at DESC, gig_key").all() as MarkRow[]).map(markFromRow);
}

/** Takes a gig off the refer-out list. Its inquiry and introductions are kept as history. */
export function unmarkReferOut(gigKey: string, opts: DbOption = {}): boolean {
  return open(opts).prepare("DELETE FROM referral_gigs WHERE gig_key = ?").run(gigKey).changes > 0;
}

// ---- Employers -------------------------------------------------------------

export interface EmployerReferralPolicy {
  companyKey: string;
  companyName: string;
  stance: EmployerStance;
  terms: string | null;
  evidence: string | null;
  updatedAt: string;
}

type EmployerRow = { company_key: string; company_name: string; stance: EmployerStance; terms: string | null; evidence: string | null; updated_at: string };
const employerFromRow = (r: EmployerRow): EmployerReferralPolicy => ({
  companyKey: r.company_key,
  companyName: r.company_name,
  stance: r.stance,
  terms: r.terms,
  evidence: r.evidence,
  updatedAt: r.updated_at,
});

/** Records an employer's stance. Omitted terms or evidence keep what is stored. */
export function setEmployerReferralPolicy(
  company: string,
  policy: { stance: EmployerStance; terms?: string; evidence?: string },
  opts: Options = {},
): EmployerReferralPolicy {
  const key = canonicalCompanyKey(company);
  if (!key) throw new Error("setEmployerReferralPolicy: missing employer name");
  const db = open(opts);
  db.prepare(
    `INSERT INTO referral_employers (company_key, company_name, stance, terms, evidence, updated_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(company_key) DO UPDATE SET company_name = excluded.company_name, stance = excluded.stance,
       terms = COALESCE(excluded.terms, referral_employers.terms),
       evidence = COALESCE(excluded.evidence, referral_employers.evidence), updated_at = excluded.updated_at`,
  ).run(key, company, policy.stance, policy.terms?.trim() || null, policy.evidence?.trim() || null, stamp(opts));
  return getEmployerReferralPolicy(company, { db })!;
}

export function getEmployerReferralPolicy(company: string | undefined, opts: DbOption = {}): EmployerReferralPolicy | null {
  const key = canonicalCompanyKey(company);
  if (!key) return null;
  const row = open(opts).prepare("SELECT * FROM referral_employers WHERE company_key = ?").get(key) as EmployerRow | undefined;
  return row ? employerFromRow(row) : null;
}

// ---- Inquiries -------------------------------------------------------------

export interface ReferralInquiry {
  gigKey: string;
  draft: string;
  status: InquiryStatus;
  approvedAt: string | null;
  sentAt: string | null;
  reply: "accepts" | "refuses" | null;
  terms: string | null;
  termsAgreedAt: string | null;
  updatedAt: string;
}

type InquiryRow = {
  gig_key: string;
  draft: string;
  status: InquiryStatus;
  approved_at: string | null;
  sent_at: string | null;
  reply: "accepts" | "refuses" | null;
  terms: string | null;
  terms_agreed_at: string | null;
  updated_at: string;
};
const inquiryFromRow = (r: InquiryRow): ReferralInquiry => ({
  gigKey: r.gig_key,
  draft: r.draft,
  status: r.status,
  approvedAt: r.approved_at,
  sentAt: r.sent_at,
  reply: r.reply,
  terms: r.terms,
  termsAgreedAt: r.terms_agreed_at,
  updatedAt: r.updated_at,
});

/** Saves the note to the employer as a draft. Editing an approved note makes it a draft again; a sent one cannot change. */
export function saveInquiryDraft(gigKey: string, draft: string, opts: Options = {}): ReferralInquiry {
  const db = open(opts);
  const current = getInquiry(gigKey, { db });
  if (current?.status === "sent") throw new Error(`saveInquiryDraft: the note for ${gigKey} was already sent`);
  db.prepare(
    `INSERT INTO referral_inquiries (gig_key, draft, status, updated_at) VALUES (?, ?, 'draft', ?)
     ON CONFLICT(gig_key) DO UPDATE SET draft = excluded.draft, status = 'draft', approved_at = NULL, updated_at = excluded.updated_at`,
  ).run(gigKey, draft, stamp(opts));
  return getInquiry(gigKey, { db })!;
}

export function getInquiry(gigKey: string, opts: DbOption = {}): ReferralInquiry | null {
  const row = open(opts).prepare("SELECT * FROM referral_inquiries WHERE gig_key = ?").get(gigKey) as InquiryRow | undefined;
  return row ? inquiryFromRow(row) : null;
}

/** The owner approves the note as written. Approving twice is a no-op. */
export function approveInquiry(gigKey: string, opts: Options = {}): ReferralInquiry {
  const db = open(opts);
  const current = getInquiry(gigKey, { db });
  if (!current) throw new Error(`approveInquiry: no note drafted for ${gigKey}`);
  if (current.status !== "draft") return current;
  const now = stamp(opts);
  db.prepare("UPDATE referral_inquiries SET status = 'approved', approved_at = ?, updated_at = ? WHERE gig_key = ?").run(now, now, gigKey);
  return getInquiry(gigKey, { db })!;
}

/** Records that the owner sent the approved note. Refused for a note the owner has not approved. */
export function recordInquirySent(gigKey: string, opts: Options & { sentAt?: string } = {}): ReferralInquiry {
  const db = open(opts);
  const current = getInquiry(gigKey, { db });
  if (!current) throw new Error(`recordInquirySent: no note drafted for ${gigKey}`);
  if (current.status === "draft") throw new Error(`recordInquirySent: the note for ${gigKey} is not approved; the owner approves it first`);
  if (current.status === "sent") return current;
  const now = stamp(opts);
  db.prepare("UPDATE referral_inquiries SET status = 'sent', sent_at = ?, updated_at = ? WHERE gig_key = ?").run(opts.sentAt ?? now, now, gigKey);
  return getInquiry(gigKey, { db })!;
}

/**
 * Records the employer's reply. `agreed` says the owner and the employer
 * agreed to the terms, which a person's details wait for.
 */
export function recordEmployerReply(
  gigKey: string,
  reply: { answer: "accepts" | "refuses"; terms?: string; agreed?: boolean },
  opts: Options = {},
): ReferralInquiry {
  const db = open(opts);
  return withTransaction(db, () => {
    const current = getInquiry(gigKey, { db });
    if (!current) throw new Error(`recordEmployerReply: no note drafted for ${gigKey}`);
    if (current.status !== "sent") throw new Error(`recordEmployerReply: the note for ${gigKey} has not been sent`);
    if (reply.answer === "refuses" && reply.agreed) throw new Error("recordEmployerReply: an employer that refuses has not agreed to terms");
    const terms = reply.terms?.trim() || current.terms;
    if (reply.agreed && !terms) throw new Error("recordEmployerReply: record the terms that were agreed");
    const now = stamp(opts);
    // New terms void an earlier agreement until they are agreed in turn.
    const keepAgreement = reply.answer === "accepts" && terms === current.terms;
    const agreedAt = reply.agreed ? now : keepAgreement ? current.termsAgreedAt : null;
    db.prepare("UPDATE referral_inquiries SET reply = ?, terms = ?, terms_agreed_at = ?, updated_at = ? WHERE gig_key = ?").run(
      reply.answer,
      terms,
      agreedAt,
      now,
      gigKey,
    );
    return getInquiry(gigKey, { db })!;
  });
}

// ---- Introductions ---------------------------------------------------------

export interface ReferralIntro {
  gigKey: string;
  personId: number;
  roleConsentAt: string | null;
  roleConsentHow: string | null;
  introducedAt: string | null;
  outcome: IntroOutcome;
  feeAmount: number | null;
  feeCurrency: string | null;
  feeStatus: FeeStatus;
  note: string | null;
  updatedAt: string;
}

type IntroRow = {
  gig_key: string;
  person_id: number;
  role_consent_at: string | null;
  role_consent_how: string | null;
  introduced_at: string | null;
  outcome: IntroOutcome;
  fee_amount: number | null;
  fee_currency: string | null;
  fee_status: FeeStatus;
  note: string | null;
  updated_at: string;
};
const introFromRow = (r: IntroRow): ReferralIntro => ({
  gigKey: r.gig_key,
  personId: r.person_id,
  roleConsentAt: r.role_consent_at,
  roleConsentHow: r.role_consent_how,
  introducedAt: r.introduced_at,
  outcome: r.outcome,
  feeAmount: r.fee_amount,
  feeCurrency: r.fee_currency,
  feeStatus: r.fee_status,
  note: r.note,
  updatedAt: r.updated_at,
});

function ensureIntroRow(db: DatabaseSync, gigKey: string, personId: number, now: string): void {
  if (!getReferralPerson(personId, { db })) throw new Error(`no person ${personId}`);
  db.prepare("INSERT INTO referral_intros (gig_key, person_id, updated_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(gigKey, personId, now);
}

/** Records that the person said yes to being put forward for this specific role. */
export function recordRoleConsent(gigKey: string, personId: number, consent: { at: string; how: string }, opts: Options = {}): ReferralIntro {
  if (!consent.how.trim()) throw new Error("recordRoleConsent: say how the person said yes");
  const db = open(opts);
  const now = stamp(opts);
  return withTransaction(db, () => {
    ensureIntroRow(db, gigKey, personId, now);
    db.prepare("UPDATE referral_intros SET role_consent_at = ?, role_consent_how = ?, updated_at = ? WHERE gig_key = ? AND person_id = ?").run(
      consent.at,
      consent.how.trim(),
      now,
      gigKey,
      personId,
    );
    return getIntro(gigKey, personId, { db })!;
  });
}

/** Clears a person's yes to a role (they changed their mind). */
export function withdrawRoleConsent(gigKey: string, personId: number, opts: Options = {}): ReferralIntro | null {
  const db = open(opts);
  db.prepare("UPDATE referral_intros SET role_consent_at = NULL, role_consent_how = NULL, updated_at = ? WHERE gig_key = ? AND person_id = ?").run(
    stamp(opts),
    gigKey,
    personId,
  );
  return getIntro(gigKey, personId, { db });
}

export function getIntro(gigKey: string, personId: number, opts: DbOption = {}): ReferralIntro | null {
  const row = open(opts).prepare("SELECT * FROM referral_intros WHERE gig_key = ? AND person_id = ?").get(gigKey, personId) as IntroRow | undefined;
  return row ? introFromRow(row) : null;
}

export function listIntros(filter: { gigKey?: string; personId?: number } = {}, opts: DbOption = {}): ReferralIntro[] {
  const rows = open(opts)
    .prepare(
      `SELECT * FROM referral_intros WHERE (? IS NULL OR gig_key = ?) AND (? IS NULL OR person_id = ?)
       ORDER BY gig_key, person_id`,
    )
    .all(filter.gigKey ?? null, filter.gigKey ?? null, filter.personId ?? null, filter.personId ?? null) as IntroRow[];
  return rows.map(introFromRow);
}

/** Stamps the introduction date. The caller checks first that the person may be shared (src/lib/referrals/). */
export function stampIntroduced(gigKey: string, personId: number, introducedAt: string, opts: Options = {}): ReferralIntro {
  const db = open(opts);
  db.prepare("UPDATE referral_intros SET introduced_at = ?, updated_at = ? WHERE gig_key = ? AND person_id = ?").run(
    introducedAt,
    stamp(opts),
    gigKey,
    personId,
  );
  const intro = getIntro(gigKey, personId, { db });
  if (!intro) throw new Error(`stampIntroduced: no introduction for person ${personId} on ${gigKey}`);
  return intro;
}

export interface IntroOutcomeUpdate {
  outcome?: IntroOutcome;
  feeAmount?: number | null;
  feeCurrency?: string | null;
  feeStatus?: FeeStatus;
  note?: string | null;
}

/** Updates the outcome and fee of an introduction that was made. */
export function updateIntroOutcome(gigKey: string, personId: number, update: IntroOutcomeUpdate, opts: Options = {}): ReferralIntro {
  const db = open(opts);
  const current = getIntro(gigKey, personId, { db });
  if (!current?.introducedAt) throw new Error(`updateIntroOutcome: person ${personId} was not introduced for ${gigKey}`);
  const next = {
    outcome: update.outcome ?? current.outcome,
    feeAmount: update.feeAmount !== undefined ? update.feeAmount : current.feeAmount,
    feeCurrency: update.feeCurrency !== undefined ? update.feeCurrency : current.feeCurrency,
    feeStatus: update.feeStatus ?? current.feeStatus,
    note: update.note !== undefined ? update.note : current.note,
  };
  db.prepare(
    `UPDATE referral_intros SET outcome = ?, fee_amount = ?, fee_currency = ?, fee_status = ?, note = ?, updated_at = ?
     WHERE gig_key = ? AND person_id = ?`,
  ).run(next.outcome, next.feeAmount, next.feeCurrency, next.feeStatus, next.note, stamp(opts), gigKey, personId);
  return getIntro(gigKey, personId, { db })!;
}
