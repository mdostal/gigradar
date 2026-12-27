// The application snapshot (#689): what was true at the moment an
// application was sent, kept as one JSON value in
// `applications.snapshot_json`. Later scans rewrite the gig, never this.
// Only a live send is captured; imports, tracker rows, mail and "mark as
// sent" leave the column NULL. The contract is docs/application-snapshot.md.
//
// The posting text and the pay asked are private: never log them, and never
// put them in an error, a warning or an issue.
import { createHash } from "node:crypto";
import { loadResume } from "../documents/resume-store.js";
import type { ApplyProfileConfig, Gig, Rate } from "../types.js";
import { getDb } from "./db.js";
import type { DbOption } from "./gigs.js";
import { getTailoredResume, tailoredResumeIdFrom } from "./tailored-resumes.js";
import type { StoredGig } from "./types.js";

export type PayBasis = "total" | "base" | "unknown";

export type PayAsk =
  | { state: "stated"; amount: number; unit: Rate["unit"] }
  | { state: "not-asked" }
  | { state: "unknown" };

export interface ApplicationSnapshot {
  v: 1;
  capturedAt: string;
  /** Null when nobody said which resume went. A null hash means its file could not be read. */
  resume: { id: string; sha256: string | null } | null;
  posting: { text: string; sha256: string } | null;
  /** The pay on the posting. `check-pay` is a figure flagged as unlikely that nobody has verified. */
  postedRange: { min?: number; max?: number; unit?: Rate["unit"]; basis: PayBasis; state: "posted" | "check-pay" | "not-posted" };
  /** The gig's pay level. Null when it was never judged; a null id when it was judged and has none. */
  level: { id: string | null; source: "rule" | "manual" | null } | null;
  ask: PayAsk;
  corrections: { field: "resume" | "ask"; at: string }[];
}

export type SnapshotGap = "resume" | "ask" | "posting";

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/** Whether the posting's pay is base or total pay, as its text says. Both or neither is `unknown`. */
export function payBasis(gig: Pick<Gig, "description">): PayBasis {
  const text = gig.description ?? "";
  const base = /\bbase\s+(?:salary|pay)\b/i.test(text);
  const total = /\btotal\s+compensation\b|\bOTE\b/i.test(text);
  if (base === total) return "unknown";
  return base ? "base" : "total";
}

export interface ResumeEvidence {
  resume: ApplicationSnapshot["resume"];
  /** Why there is no hash. Names the resume, never a path. */
  warning?: string;
}

/**
 * The resume `resumeUsed` names and the SHA-256 of its exact file: a
 * `tailored:<id>` by its stored hash, a stored resume by its id, else by a
 * label only one resume has. Never throws, so a resume that cannot be read
 * never stops a sent application from being recorded. Reads and decrypts a
 * file, so call it before the write transaction.
 */
export function resolveResumeEvidence(resumeUsed: string | null | undefined, applyProfile: Pick<ApplyProfileConfig, "resumes"> | undefined, opts: DbOption = {}): ResumeEvidence {
  const name = resumeUsed?.trim();
  if (!name) return { resume: null };
  const unread = (id: string, why: string): ResumeEvidence => ({ resume: { id, sha256: null }, warning: `Resume "${id}" ${why}, so its hash is not in the snapshot.` });
  try {
    const tailoredId = tailoredResumeIdFrom(name);
    if (tailoredId !== null) {
      const tailored = getTailoredResume(tailoredId, opts);
      return tailored ? { resume: { id: name, sha256: tailored.pdfSha256 } } : unread(name, "is not stored");
    }
    const resumes = Array.isArray(applyProfile?.resumes) ? applyProfile.resumes : [];
    const labelled = resumes.filter((entry) => entry.label === name);
    const record = resumes.find((entry) => entry.id === name) ?? (labelled.length === 1 ? labelled[0] : undefined);
    if (!record) return unread(name, labelled.length > 1 ? "is the label of more than one stored resume" : "is not a stored resume");
    try {
      const file = loadResume(record.path);
      return file ? { resume: { id: record.id, sha256: sha256(file.data) } } : unread(record.id, "has no file");
    } catch {
      // The error names the path, so it is not passed on.
      return unread(record.id, "could not be read");
    }
  } catch {
    return unread(name, "could not be looked up");
  }
}

function postedRange(gig: Gig, basis: PayBasis): ApplicationSnapshot["postedRange"] {
  const amount = (value: number | undefined) => (value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined);
  const min = amount(gig.rate?.min);
  const max = amount(gig.rate?.max);
  if (!gig.rate || (min === undefined && max === undefined)) return { basis, state: "not-posted" };
  return {
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
    unit: gig.rate.unit,
    basis,
    state: gig.compAnomaly?.status === "flagged-unverified" ? "check-pay" : "posted",
  };
}

export interface SnapshotInput {
  resume: ApplicationSnapshot["resume"];
  /** Omit when nobody said: it is stored as `unknown`, never guessed. */
  ask?: PayAsk;
  /** The posting the sender had open. Used only when the gig holds no text. */
  postingText?: string;
  now?: string;
}

/** The snapshot of `gig` as it is now. */
export function buildApplicationSnapshot(gig: Gig & Pick<StoredGig, "priorityLevel" | "priorityLevelSource">, input: SnapshotInput): ApplicationSnapshot {
  const text = gig.description?.trim() ? gig.description : input.postingText;
  return {
    v: 1,
    capturedAt: input.now ?? new Date().toISOString(),
    resume: input.resume,
    posting: postingOf(text),
    postedRange: postedRange(gig, payBasis({ description: text })),
    level: gig.priorityLevelSource ? { id: gig.priorityLevel ?? null, source: gig.priorityLevelSource } : null,
    ask: input.ask ?? { state: "unknown" },
    corrections: [],
  };
}

function postingOf(text: string | undefined): ApplicationSnapshot["posting"] {
  return text?.trim() ? { text, sha256: sha256(text) } : null;
}

/** What a repeated call for an application already on record may do to its snapshot. */
export interface SnapshotRetry {
  /** The posting text the call itself gave. The gig's text of today is never used. */
  postingText?: string;
  /** Replace a resume or ask already stored, and list the correction. */
  correct?: boolean;
}

/**
 * `stored` with what a later live call may add: a missing resume, ask or
 * posting text, and with `correct` a different resume or ask. The posted
 * range, the level and a stored posting never change.
 */
export function mergeApplicationSnapshot(stored: ApplicationSnapshot, later: ApplicationSnapshot, retry: SnapshotRetry = {}): ApplicationSnapshot {
  const merged = { ...stored, corrections: [...stored.corrections] };
  const { resume, ask } = later;
  if (resume) {
    if (!stored.resume) {
      merged.resume = resume;
    } else if (retry.correct && resume.id !== stored.resume.id) {
      // The same id is the same resume: its file may have been replaced since, so today's hash proves nothing.
      merged.resume = resume;
      merged.corrections.push({ field: "resume", at: later.capturedAt });
    }
  }
  if (ask.state !== "unknown") {
    if (stored.ask.state === "unknown") {
      merged.ask = ask;
    } else if (retry.correct && !sameAsk(ask, stored.ask)) {
      merged.ask = ask;
      merged.corrections.push({ field: "ask", at: later.capturedAt });
    }
  }
  merged.posting = stored.posting ?? postingOf(retry.postingText);
  return merged;
}

function sameAsk(a: PayAsk, b: PayAsk): boolean {
  if (a.state === "stated" && b.state === "stated") return a.amount === b.amount && a.unit === b.unit;
  return a.state === b.state;
}

/** What nobody has said yet. An ask of `not-asked` is complete. */
export function missingFromSnapshot(snapshot: ApplicationSnapshot): SnapshotGap[] {
  return [
    ...(snapshot.resume ? [] : ["resume" as const]),
    ...(snapshot.ask.state === "unknown" ? ["ask" as const] : []),
    ...(snapshot.posting ? [] : ["posting" as const]),
  ];
}

/** A stored `snapshot_json`, or null when there is none this version can read. */
export function readSnapshotJson(json: string | null | undefined): ApplicationSnapshot | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as ApplicationSnapshot;
    return value?.v === 1 ? value : null;
  } catch {
    return null;
  }
}

/** The snapshot kept with the application for `gigKey`; null when none was captured. */
export function getApplicationSnapshot(gigKey: string, opts: DbOption = {}): ApplicationSnapshot | null {
  const row = (opts.db ?? getDb()).prepare("SELECT snapshot_json FROM applications WHERE gig_key = ?").get(gigKey) as { snapshot_json: string | null } | undefined;
  return readSnapshotJson(row?.snapshot_json);
}
