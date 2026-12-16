// Deterministic claim extraction (PANT-2018): the part of a crawl that
// needs no model.
//
// LinkedIn export CSVs are read column by column. Resumes and notes get a
// pass over what has a fixed shape: a "Skills" section or line, and
// "Role, Employer   2015 - 2019" lines. These run before the model pass and
// are kept when the model pass fails (a usage cap, no credential), so a
// crawl still yields the structured spine of a career on its own.
//
// Every claim's passage is an exact line of its source, like a model
// claim, so the tree's evidence check (tree.ts) holds for both.
import type { ProfileClaim } from "./tree.js";

type LinkedInSpec = {
  kind: ProfileClaim["kind"];
  /** Columns joined with a space to make the name; the first header that exists wins for each part. */
  name: string[][];
  employer?: string[];
  start?: string[];
  end?: string[];
  /** Columns that must all be present to recognize the file. */
  required: string[];
};

/**
 * LinkedIn export files with a structured shape, keyed by lowercased file
 * name. Files not listed (Education, Recommendations_Received, Honors,
 * Profile Summary...) are prose and go to the model pass like any document.
 */
export const LINKEDIN_FILES: Record<string, LinkedInSpec> = {
  "positions.csv": { kind: "role", name: [["Title"]], employer: ["Company Name"], start: ["Started On"], end: ["Finished On"], required: ["Company Name", "Title"] },
  "skills.csv": { kind: "skill", name: [["Name"]], required: ["Name"] },
  "certifications.csv": { kind: "skill", name: [["Name"]], start: ["Started On"], end: ["Finished On"], required: ["Name"] },
  "projects.csv": { kind: "project", name: [["Title"]], start: ["Started On"], end: ["Finished On"], required: ["Title"] },
  "endorsement_received_info.csv": { kind: "skill", name: [["Skill Name"]], required: ["Skill Name"] },
  "profile.csv": { kind: "person", name: [["First Name"], ["Last Name"]], required: ["First Name"] },
};

/** CSV records (quoted fields may span lines) and the cells of one record. */
function csvRecords(text: string): string[] {
  return text.match(/(?:"(?:[^"]|"")*"|[^"\r\n])+/g) ?? [];
}
export function csvCells(record: string): string[] {
  return Array.from((record + ",").matchAll(/(?:"((?:[^"]|"")*)"|([^",]*)),/g), ([, quoted, plain]) => quoted?.replaceAll('""', '"').trim() ?? plain?.trim() ?? "");
}

/** Claims from one LinkedIn export file. Throws when the columns are not the ones that file should have. */
export function parseLinkedInCsv(text: string, spec: LinkedInSpec): ProfileClaim[] {
  const records = csvRecords(text);
  const headerIndex = records.findIndex((record) => {
    const header = csvCells(record);
    return spec.required.every((column) => header.includes(column));
  });
  if (headerIndex < 0) throw new Error("Unrecognized LinkedIn export columns");
  const headers = csvCells(records[headerIndex] ?? "");
  const pick = (row: string[], columns?: string[]) => {
    for (const column of columns ?? []) {
      const index = headers.indexOf(column);
      if (index >= 0 && row[index]) return row[index]!;
    }
    return null;
  };
  return records.slice(headerIndex + 1).flatMap((passage) => {
    const row = csvCells(passage);
    const name = spec.name.map((columns) => pick(row, columns)).filter(Boolean).join(" ");
    if (!name) return [];
    return [{ kind: spec.kind, name, employer: pick(row, spec.employer), start: pick(row, spec.start), end: pick(row, spec.end), passage }];
  });
}

const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?";
const POINT = `(?:(?:${MONTH}\\s+)?(?:19|20)\\d{2}|(?:0?[1-9]|1[0-2])/(?:19|20)\\d{2})`;
const RANGE = new RegExp(`(${POINT})\\s*(?:-|–|—|to|until)\\s*(${POINT}|present|current|now|today)`, "i");
const SKILLS_HEADING = /^\s*(?:#+\s*|\*\*)?(?:technical\s+|core\s+|key\s+)?(?:skills|technologies|tech(?:nical)?\s+stack|tools(?:\s+(?:&|and)\s+technologies)?)\s*(?:\*\*)?\s*:?\s*(.*)$/i;
const HEADING = /^\s*(?:#+\s+\S|[A-Z][A-Z &/]{3,}$)/;
const SEPARATORS = /\s*(?:,|;|\||•|·|•|\t)\s*/;

/** Skill names on one line of a skills section: split on list separators, drop list markers and labels. */
function skillNames(line: string): string[] {
  const body = line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").replace(/^[^:,]{1,30}:\s*(?=\S)/, "");
  return body
    .split(SEPARATORS)
    .map((part) => part.replace(/^[-*+\s]+|[.\s]+$/g, "").trim())
    .filter((part) => part.length >= 1 && part.length <= 40 && /[\p{L}]/u.test(part) && part.split(/\s+/).length <= 4);
}

/** Splits "Role, Employer", "Role at Employer", "Role | Employer", "Role - Employer" into its two parts. */
function roleAndEmployer(text: string): { role: string; employer: string } | null {
  const cleaned = text.replace(/^\s*(?:#+|[-*+]|\*\*)\s*/, "").replace(/[\s,|–—(:-]+$/, "").replace(/\*\*/g, "").trim();
  const match = /^(.{2,80}?)\s+(?:at|@)\s+(.{2,80})$/i.exec(cleaned) ?? /^(.{2,80}?)\s*(?:,|\||\s[–—-]\s)\s*(.{2,80})$/.exec(cleaned);
  if (!match) return null;
  const role = match[1]!.trim();
  const employer = match[2]!.trim();
  if (!/[\p{L}]/u.test(role) || !/[\p{L}]/u.test(employer)) return null;
  return { role, employer };
}

/**
 * Structured claims a resume or note states in a fixed shape: skills from
 * a "Skills" heading (and the lines under it until the next heading or
 * blank line) or an inline "Skills: a, b" line; roles from lines that pair
 * a role and an employer with a date range. Older stacks and early roles
 * are kept like any other: nothing is filtered by era.
 */
export function deterministicClaims(text: string): ProfileClaim[] {
  const claims: ProfileClaim[] = [];
  const seen = new Set<string>();
  const add = (claim: ProfileClaim) => {
    const key = `${claim.kind}\0${claim.name.toLowerCase()}\0${claim.employer ?? ""}\0${claim.start ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    claims.push(claim);
  };
  const lines = text.split(/\r?\n/);
  let inSkills = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      inSkills = false;
      continue;
    }
    const heading = SKILLS_HEADING.exec(line);
    if (heading) {
      inSkills = true;
      for (const name of skillNames(heading[1] ?? "")) add({ kind: "skill", name, employer: null, start: null, end: null, passage: line });
      continue;
    }
    if (inSkills && HEADING.test(line)) inSkills = false;
    if (inSkills) {
      for (const name of skillNames(line)) add({ kind: "skill", name, employer: null, start: null, end: null, passage: line });
      continue;
    }
    const range = RANGE.exec(line);
    if (range) {
      const parts = roleAndEmployer(line.slice(0, range.index));
      if (parts) {
        const end = /^(?:present|current|now|today)$/i.test(range[2]!) ? "Present" : range[2]!;
        add({ kind: "role", name: parts.role, employer: parts.employer, start: range[1]!, end, passage: line });
      }
    }
  }
  return claims;
}
