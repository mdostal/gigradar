// Resume hygiene (PANT-2813): text that may be true and sourced, but must
// never reach an employer as a resume line.
//
// The career graph keeps every source passage verbatim, so its evidence
// holds raw LinkedIn export rows (`"Austin, TX",Jan 2025,Apr 2026`) and the
// owner's answers stored as question and answer ("Does the owner have X?",
// "has not worked at ...", "Owner-confirmed ..."). Grounding passes them
// (they are quotes), so they are kept out here: csvProseCells() turns a raw
// export row into its prose cells, and resumeHygieneIssues() is the hard
// check every resume line passes before a PDF can be marked ready.
import { csvCells } from "../profile-ingestion/deterministic.js";

export type ResumeHygieneCode = "csv-artifact" | "question" | "owner-note" | "negative-disclaimer" | "broken-sentence";

export interface ResumeHygieneIssue {
  code: ResumeHygieneCode;
  message: string;
}

const URL = /\bhttps?:\/\/\S+/gi;
const CHECKS: Array<{ code: ResumeHygieneCode; pattern: RegExp; message: string }> = [
  { code: "csv-artifact", pattern: /"\s*,\s*"|^[^"\n]*,"|",\s*\S|^"|(?:^|[^"\s])"$/, message: "holds a raw CSV fragment (quoted cells or column separators)" },
  { code: "question", pattern: /\?/, message: "is a question, not a statement of work" },
  { code: "owner-note", pattern: /\bowner[- ]confirmed\b|\bowner (?:says|said|answered|notes?)\b/i, message: "is an internal owner note, not resume text" },
  {
    code: "negative-disclaimer",
    pattern: /\b(?:has|have|had) not (?:worked|been|used|held)\b|\b(?:hasn't|haven't|hadn't) (?:worked|been|used|held)\b|\bno to all\b|\bnever (?:worked|been employed)\b/i,
    message: "is a negative disclaimer from an owner answer",
  },
  { code: "broken-sentence", pattern: /(?:\s|,)\.$|\b(?:and|or|with|of|the)\s*\.$/i, message: "is cut off mid-sentence" },
];

/** What keeps `text` off a resume, or an empty list when it may go on one. URLs are not checked for "?". */
export function resumeHygieneIssues(text: string): ResumeHygieneIssue[] {
  const plain = text.replace(URL, "").trim();
  return CHECKS.filter(({ pattern }) => pattern.test(plain)).map(({ code, message }) => ({ code, message }));
}

export const isResumeSafe = (text: string): boolean => resumeHygieneIssues(text).length === 0;

// A raw export row: quoted cells next to separators, or a leading run of unquoted cells before a quoted one.
const CSV_ROW = /"\s*,|,\s*"/;
const DATE_CELL = /^(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?(?:19|20)\d{2}(?:-\d{2})?$|^(?:present|current)$/i;

/**
 * The prose of `passage` when it is a raw CSV export row: each cell of at
 * least four words that is not a date, in row order. Any other passage
 * comes back as it is.
 */
export function csvProseCells(passage: string): string[] {
  if (!CSV_ROW.test(passage)) return [passage];
  return csvCells(passage)
    .map((cell) => cell.trim())
    .filter((cell) => cell.split(/\s+/).length >= 4 && /\p{L}/u.test(cell) && !DATE_CELL.test(cell));
}
