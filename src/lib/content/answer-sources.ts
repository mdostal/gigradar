import type { DatabaseSync } from "node:sqlite";
import { getDb } from "../store/db.js";

export interface ConfirmedDraftAnswer {
  id: string;
  question: string;
  answer: string;
}

export function listConfirmedDraftAnswers(db: DatabaseSync = getDb()): ConfirmedDraftAnswer[] {
  // PANT-1838 owns this table. Installs without answer memory can still draft from the library.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'applicant_answers'").get()) return [];
  return db.prepare("SELECT id, question, answer FROM applicant_answers WHERE source = 'owner' ORDER BY id")
    .all() as unknown as ConfirmedDraftAnswer[];
}
