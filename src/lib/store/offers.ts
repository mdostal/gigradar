// Job offers for the offer comparison (#725). An offer is typed in or read
// from a letter, stored as a draft, and only counts in a comparison once the
// owner confirms it. Editing a confirmed offer makes it a draft again.
//
// Like engagements.ts, this module owns its table, creates it on the first
// write (a read of a store without it finds nothing and changes nothing,
// #751) and is the only place that writes SQL against it. The math lives in
// src/lib/offers/. The letter's full text is never stored: what was read
// from it is, with the sentence each figure came from (`found`).
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { OfferSchema, type Offer } from "../offers/schema.js";
import type { LetterField } from "../offers/letter.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";

export const OFFER_ORIGINS = ["typed", "letter"] as const;
export type OfferOrigin = (typeof OFFER_ORIGINS)[number];

export const OFFERS_SQL = `
CREATE TABLE IF NOT EXISTS job_offers (
  id TEXT PRIMARY KEY,
  label TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('typed', 'letter')),
  offer_json TEXT NOT NULL,
  found_json TEXT NOT NULL DEFAULT '[]',
  confirmed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`;

const ready = new WeakSet<DatabaseSync>();

export function ensureOffersSchema(db: DatabaseSync): void {
  if (ready.has(db)) return;
  db.exec(OFFERS_SQL);
  ready.add(db);
}

function open(opts: DbOption): DatabaseSync {
  const db = opts.db ?? getDb();
  ensureOffersSchema(db);
  return db;
}

/** The store for a read, or undefined when no offer was ever saved: a read never creates the table. */
function openForRead(opts: DbOption): DatabaseSync | undefined {
  const db = opts.db ?? getDb();
  if (ready.has(db)) return db;
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_offers'").get() ? db : undefined;
}

export interface StoredOffer {
  id: string;
  label: string | null;
  origin: OfferOrigin;
  /** The offer as saved: complete once confirmed, possibly partial while a draft. */
  offer: Record<string, unknown>;
  /** What was read from the letter, with the sentence each number came from. */
  found: LetterField[];
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

type Row = {
  id: string;
  label: string | null;
  origin: OfferOrigin;
  offer_json: string;
  found_json: string;
  confirmed_at: string | null;
  created_at: string;
  updated_at: string;
};

function fromRow(r: Row): StoredOffer {
  return {
    id: r.id,
    label: r.label,
    origin: r.origin,
    offer: JSON.parse(r.offer_json) as Record<string, unknown>,
    found: JSON.parse(r.found_json) as LetterField[],
    confirmedAt: r.confirmed_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export interface SaveOfferInput {
  id?: string;
  origin: OfferOrigin;
  offer: Record<string, unknown>;
  found?: LetterField[];
}

/** Saves an offer as a draft (new, or replacing an existing one, which then needs confirming again). */
export function saveOfferDraft(input: SaveOfferInput, opts: DbOption & { now?: string } = {}): StoredOffer {
  const db = open(opts);
  const now = opts.now ?? new Date().toISOString();
  const id = input.id ?? randomUUID();
  const label = typeof input.offer.label === "string" ? input.offer.label : null;
  db.prepare(
    `INSERT INTO job_offers (id, label, origin, offer_json, found_json, confirmed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
     ON CONFLICT(id) DO UPDATE SET label = excluded.label, offer_json = excluded.offer_json,
       found_json = CASE WHEN excluded.found_json = '[]' THEN job_offers.found_json ELSE excluded.found_json END,
       confirmed_at = NULL, updated_at = excluded.updated_at`,
  ).run(id, label, input.origin, JSON.stringify(input.offer), JSON.stringify(input.found ?? []), now, now);
  return getOffer(id, { db })!;
}

export function getOffer(id: string, opts: DbOption = {}): StoredOffer | null {
  const row = openForRead(opts)?.prepare("SELECT * FROM job_offers WHERE id = ?").get(id) as Row | undefined;
  return row ? fromRow(row) : null;
}

export function listOffers(opts: DbOption & { confirmedOnly?: boolean } = {}): StoredOffer[] {
  const where = opts.confirmedOnly ? "WHERE confirmed_at IS NOT NULL" : "";
  const db = openForRead(opts);
  if (!db) return [];
  const rows = db.prepare(`SELECT * FROM job_offers ${where} ORDER BY created_at, id`).all() as Row[];
  return rows.map(fromRow);
}

/**
 * The owner confirms an offer, optionally with corrections. The offer must
 * then be complete (OfferSchema); a draft that is not throws with what is
 * wrong and stays a draft. Confirming the same offer again is a no-op.
 */
export function confirmOffer(
  id: string,
  corrections: Record<string, unknown> | undefined,
  opts: DbOption & { now?: string } = {},
): StoredOffer {
  const db = open(opts);
  const current = getOffer(id, { db });
  if (!current) throw new Error(`confirmOffer: no offer ${id}`);
  const merged = corrections ? { ...current.offer, ...corrections } : current.offer;
  const parsed = OfferSchema.safeParse(merged);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join(".") || "offer"}: ${i.message}`).join("; ");
    throw new Error(`confirmOffer: the offer is not complete yet (${problems})`);
  }
  if (current.confirmedAt && !corrections) return current;
  const now = opts.now ?? new Date().toISOString();
  db.prepare("UPDATE job_offers SET label = ?, offer_json = ?, confirmed_at = ?, updated_at = ? WHERE id = ?").run(
    parsed.data.label,
    JSON.stringify(parsed.data),
    now,
    now,
    id,
  );
  return getOffer(id, { db })!;
}

/** A confirmed offer, parsed. Throws for a draft or an unknown id. */
export function confirmedOffer(id: string, opts: DbOption = {}): Offer {
  const stored = getOffer(id, opts);
  if (!stored) throw new Error(`no offer ${id}`);
  if (!stored.confirmedAt) throw new Error(`offer ${id} (${stored.label ?? "no label"}) is a draft; the owner has to confirm it first`);
  return OfferSchema.parse(stored.offer);
}

export function deleteOffer(id: string, opts: DbOption = {}): boolean {
  return (openForRead(opts)?.prepare("DELETE FROM job_offers WHERE id = ?").run(id).changes ?? 0) > 0;
}
