// GigRadar -> Sosia format-1 export writer (PANT-4746).
//
// Reads GigRadar's own store (encrypted resumes, tailored resumes, corpus
// originals, career knowledge graph, and episode transcripts) and writes a
// private hand-over folder (0700 dirs, 0600 files, manifest.json last) that
// `sosia feed DIR` consumes into an own twin.
//
// Never prints or includes personal names, titles, or text in logs or errors.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { readRawConfig } from "../config/save.js";
import { getResumePath, loadResume } from "../documents/resume-store.js";
import {
  backsDirectly,
  ensureCareerGraphSchema,
  listCareerEdges,
  listCareerEvidence,
  listCareerNodes,
  type CareerEdge,
  type CareerNode,
} from "../store/career-graph.js";
import { listCorpusSources } from "../store/corpus-sources.js";
import { getDb } from "../store/db.js";
import { listEpisodes, type Episode } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";
import { getDefaultDataDir } from "../store/path.js";
import type { ResumeRecord } from "../types.js";

export const SOSIA_EXPORT_FORMAT = 1 as const;

export const MAX_FILES_PER_EXPORT = 500;
export const MAX_RECORDINGS_PER_EXPORT = 500;
export const MAX_PROFILE_ENTRIES_PER_EXPORT = 2000;
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const MAX_NAME_LEN = 200;
const MAX_TEXT_LEN = 4000;
const MAX_LIST_LEN = 100;

const SUPPORTED_EXTENSIONS = new Set([".pdf", ".docx", ".doc", ".odt", ".rtf", ".html", ".htm", ".txt", ".md"]);

const MEDIA_TYPE_EXT: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
  "text/html": ".html",
  "text/plain": ".txt",
  "text/markdown": ".md",
};

// Categories that must always stay out of the Sosia hand-over.
const EXCLUDED_CONTENT_RE = /\b(family\s+health|medical\s+record|diagnosis|prescription|tax\s+return|1040|w-2|w2|1099|irs\s+filing|legal\s+brief|mediation|divorce|custody|settlement\s+agreement|attorney-client)\b/i;

export interface ManifestFileEntry {
  hash: string;
  name: string;
  kind: "original" | "resume";
  copyOf?: string;
}

export interface ManifestDoc {
  format: typeof SOSIA_EXPORT_FORMAT;
  writtenAt: string;
  files: ManifestFileEntry[];
  recordings: string[];
}

export interface ExportRole {
  employer: string;
  title: string;
  passage: string;
  in: string[];
  from?: string;
  to?: string;
  confirmed?: boolean;
}

export interface ExportItem {
  kind: string;
  name: string;
  passage: string;
  in: string[];
  employer?: string;
  usedIn?: string[];
  summary?: string;
  from?: string;
  to?: string;
  issuer?: string;
  credentialId?: string;
  skills?: string[];
  confirmed?: boolean;
}

export interface ExportProfile {
  roles: ExportRole[];
  items: ExportItem[];
}

export interface ExportRecording {
  id: string;
  title: string;
  text: string;
  at: string | null;
}

export interface ExportCounts {
  parts: number;
  files: number;
  resumes: number;
  tailored: number;
  originals: number;
  roles: number;
  items: number;
  recordings: number;
  excluded: number;
  unverifiedLinks: number;
  dryRun: boolean;
}

export interface ExportForSosiaOptions extends DbOption {
  /** Override raw config (for tests; defaults to readRawConfig()). */
  rawConfig?: Record<string, unknown> | null;
  /** Override data dir (for tests; defaults to getDefaultDataDir()). */
  dataDir?: string;
  /** Dry run: compute counts without writing anything. */
  dryRun?: boolean;
  /** Override timestamp (ISO string ending in Z) for deterministic tests. */
  now?: string;
  /** Override per-export limits (for testing multi-part splitting without huge fixtures). */
  limits?: {
    maxFiles?: number;
    maxRecordings?: number;
    maxProfileEntries?: number;
    maxJsonBytes?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
  };
  /** Test hook: invoked after writing files/profile and before writing manifest.json. */
  beforeManifest?: (partDir: string) => void;
}

interface PreparedFile {
  entry: ManifestFileEntry;
  bytes: Buffer;
  extractedText: string | null;
  sourceKeys: string[];
}

interface PreparedRecording {
  doc: ExportRecording;
  jsonBytes: Buffer;
}

export class SosiaExportError extends Error {
  constructor(
    readonly kind: string,
    readonly count: number = 1,
  ) {
    super(`Export failed: ${kind} (${count})`);
    this.name = "SosiaExportError";
  }
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function squeeze(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function trimMax(value: string, max: number): string {
  const trimmed = value.trim();
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max).trim();
}

function isValidIsoDate(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const s = raw.trim();
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(s);
  if (!match) return false;
  const year = Number(match[1]);
  const month = match[2] ? Number(match[2]) : 1;
  const day = match[3] ? Number(match[3]) : 1;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function normalizeDateRange(fromRaw: unknown, toRaw: unknown): { from?: string; to?: string } {
  const from = isValidIsoDate(fromRaw) ? fromRaw.trim() : undefined;
  const to = isValidIsoDate(toRaw) ? toRaw.trim() : undefined;
  if (from && to) {
    const shared = Math.min(from.length, to.length);
    if (from.slice(0, shared) > to.slice(0, shared)) {
      // Never emit reversed dates; omit `to` rather than letting Sosia reject the whole export.
      return { from };
    }
  }
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

function normalizeIsoTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  // Require a full datetime (with T), not a bare date.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s)) return null;
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function sanitizeBasename(raw: string, fallback: string, ext: string): string {
  const base = path.basename(raw).replace(/[\\/\x00-\x1f]/g, "_").trim();
  let name = base && base !== "." && base !== ".." ? base : fallback;
  const currentExt = path.extname(name).toLowerCase();
  if (!currentExt || !SUPPORTED_EXTENSIONS.has(currentExt)) {
    name = `${name}${ext}`;
  }
  if (name.length > MAX_NAME_LEN) {
    const e = path.extname(name);
    name = `${name.slice(0, MAX_NAME_LEN - e.length)}${e}`;
  }
  return name;
}

function uniqueFilename(desired: string, used: Set<string>): string {
  if (!used.has(desired)) {
    used.add(desired);
    return desired;
  }
  const ext = path.extname(desired);
  const stem = desired.slice(0, desired.length - ext.length);
  for (let i = 2; i < 10000; i++) {
    const suffix = `-${i}${ext}`;
    const candidate = `${stem.slice(0, MAX_NAME_LEN - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new SosiaExportError("filename_collision", 1);
}

function sanitizeRecordingId(raw: string, used: Set<string>): string {
  let cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^[^a-zA-Z0-9]+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") cleaned = "rec";
  cleaned = cleaned.slice(0, MAX_NAME_LEN);
  if (!used.has(cleaned)) {
    used.add(cleaned);
    return cleaned;
  }
  for (let i = 2; i < 10000; i++) {
    const suffix = `-${i}`;
    const candidate = `${cleaned.slice(0, MAX_NAME_LEN - suffix.length)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  throw new SosiaExportError("recording_id_collision", 1);
}

function sanitizeSpeaker(raw: string): string {
  let s = raw.trim().replace(/[^a-zA-Z0-9 .'\u2019()-]/g, "").replace(/^[^a-zA-Z0-9]+/, "").trim();
  if (!s) s = "Speaker";
  return s.slice(0, 40).trim() || "Speaker";
}

function isExcludedText(text: string): boolean {
  return EXCLUDED_CONTENT_RE.test(text);
}

function isMarkedPrivateOrOther(attrs: Record<string, unknown> | undefined | null): boolean {
  if (!attrs) return false;
  if (attrs.private === true || attrs.isPrivate === true || attrs.confidential === true) return true;
  if (attrs.owner === false || attrs.anotherPerson === true || attrs.otherPerson === true) return true;
  if (typeof attrs.visibility === "string" && attrs.visibility.toLowerCase() === "private") return true;
  return false;
}

/**
 * Lightweight text extraction for passage verification.
 * Handles UTF-8 text/markdown and standard PDFs (uncompressed and FlateDecode
 * content streams with Tj/TJ operators). Returns null when extraction is not
 * supported so callers conservatively fall back to `in: []`.
 */
function extractVerifiableText(filename: string, bytes: Buffer): string | null {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".txt" || ext === ".md") {
    if (bytes.includes(0)) return null;
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    return text.replace(/\r\n?/g, "\n").trim();
  }
  if (ext === ".pdf" || bytes.subarray(0, 5).toString("latin1") === "%PDF-") {
    return extractPdfText(bytes);
  }
  return null;
}

function unescapePdfString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[++i]!;
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else if (next === "(" || next === ")" || next === "\\") out += next;
      else if (/[0-7]/.test(next)) {
        let oct = next;
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
        if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
        out += String.fromCharCode(parseInt(oct, 8));
      } else {
        out += next;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function extractPdfStreamText(streamText: string): string[] {
  const parts: string[] = [];
  // Match (...) Tj or [...] TJ
  const opRe = /\((?:\\.|[^\\)])*\)\s*Tj|\[(?:[^\]\\]|\\.)*\]\s*TJ/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(streamText)) !== null) {
    const token = m[0];
    if (token.endsWith("Tj")) {
      const inner = token.slice(1, token.lastIndexOf(")"));
      parts.push(unescapePdfString(inner));
    } else {
      const strRe = /\((?:\\.|[^\\)])*\)/g;
      let sm: RegExpExecArray | null;
      let combined = "";
      while ((sm = strRe.exec(token)) !== null) {
        combined += unescapePdfString(sm[0].slice(1, -1));
      }
      if (combined) parts.push(combined);
    }
  }
  return parts;
}

function extractPdfText(bytes: Buffer): string {
  const raw = bytes.toString("latin1");
  const chunks: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(raw)) !== null) {
    const body = Buffer.from(m[1]!, "latin1");
    let decoded: string | null = null;
    try {
      decoded = zlib.inflateSync(body).toString("latin1");
    } catch {
      decoded = m[1]!;
    }
    if (decoded) {
      chunks.push(...extractPdfStreamText(decoded));
    }
  }
  return chunks.join(" ");
}

function passageInFile(file: PreparedFile, passage: string): boolean {
  if (!file.extractedText) return false;
  const needle = squeeze(passage);
  if (!needle) return false;
  return squeeze(file.extractedText).includes(needle);
}

function collectFiles(
  db: DatabaseSync,
  rawConfig: Record<string, unknown> | null,
  maxFileBytes: number,
): { files: PreparedFile[]; resumes: number; tailored: number; originals: number; excluded: number } {
  const files: PreparedFile[] = [];
  const usedNames = new Set<string>();
  const hashToExt = new Map<string, string>();
  const hashToCopyOf = new Map<string, string | undefined>();
  const seenFilePaths = new Set<string>();
  let resumes = 0;
  let tailored = 0;
  let originals = 0;
  let excluded = 0;
  let primaryBaseHash: string | null = null;

  const tryAddFile = (opts: {
    bytes: Buffer;
    desiredName: string;
    kind: "original" | "resume";
    copyOf?: string;
    sourceKeys: string[];
  }): boolean => {
    if (opts.bytes.length === 0 || opts.bytes.length > maxFileBytes) {
      excluded++;
      return false;
    }
    const hash = sha256(opts.bytes);
    const copyOf = opts.copyOf && opts.copyOf !== hash ? opts.copyOf : undefined;
    const name = uniqueFilename(opts.desiredName, usedNames);
    const ext = path.extname(name).toLowerCase();
    // Sosia requires identical hashes to share the same lowercased extension and copyOf.
    if (hashToExt.has(hash)) {
      if (hashToExt.get(hash) !== ext || hashToCopyOf.get(hash) !== copyOf) {
        usedNames.delete(name);
        excluded++;
        return false;
      }
    } else {
      hashToExt.set(hash, ext);
      hashToCopyOf.set(hash, copyOf);
    }
    const extractedText = extractVerifiableText(name, opts.bytes);
    if (extractedText && isExcludedText(extractedText)) {
      usedNames.delete(name);
      excluded++;
      return false;
    }
    files.push({
      entry: { hash, name, kind: opts.kind, ...(copyOf ? { copyOf } : {}) },
      bytes: opts.bytes,
      extractedText,
      sourceKeys: [...opts.sourceKeys, hash, name],
    });
    return true;
  };

  // 1. Encrypted resumes from config.applyProfile.resumes (and legacy resume.enc)
  const applyProfile = (rawConfig?.applyProfile ?? {}) as { resumes?: ResumeRecord[] };
  const resumeRecords: ResumeRecord[] = Array.isArray(applyProfile.resumes) ? applyProfile.resumes : [];
  for (const record of resumeRecords) {
    if (!record || typeof record.path !== "string") continue;
    if (seenFilePaths.has(record.path)) continue;
    seenFilePaths.add(record.path);
    const loaded = loadResume(record.path);
    if (!loaded) {
      excluded++;
      continue;
    }
    const ext = MEDIA_TYPE_EXT[loaded.mediaType] ?? ".pdf";
    const desiredName = sanitizeBasename(record.label || `resume-${record.id}`, `resume-${record.id}`, ext);
    if (
      tryAddFile({
        bytes: loaded.data,
        desiredName,
        kind: "resume",
        sourceKeys: [record.path, record.label, record.id, path.basename(record.path)],
      })
    ) {
      resumes++;
      if (!primaryBaseHash) primaryBaseHash = sha256(loaded.data);
    }
  }

  // Legacy single resume.enc if not already listed
  const legacyPath = getResumePath();
  if (!seenFilePaths.has(legacyPath) && fs.existsSync(legacyPath)) {
    const loaded = loadResume(legacyPath);
    if (loaded) {
      const ext = MEDIA_TYPE_EXT[loaded.mediaType] ?? ".pdf";
      if (
        tryAddFile({
          bytes: loaded.data,
          desiredName: `resume${ext}`,
          kind: "resume",
          sourceKeys: [legacyPath, "resume.enc"],
        })
      ) {
        resumes++;
        if (!primaryBaseHash) primaryBaseHash = sha256(loaded.data);
      }
    }
  }

  // 2. Tailored resumes from tailored_resumes table (status = 'ready')
  const hasTailoredTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tailored_resumes'").get(),
  );
  if (hasTailoredTable) {
    const rows = db
      .prepare("SELECT id, pdf FROM tailored_resumes WHERE status = 'ready' ORDER BY id ASC")
      .all() as Array<{ id: number; pdf: Uint8Array }>;
    for (const row of rows) {
      const bytes = Buffer.from(row.pdf);
      const copyOf = primaryBaseHash ?? undefined;
      if (
        tryAddFile({
          bytes,
          desiredName: `tailored-${row.id}.pdf`,
          kind: "resume",
          copyOf,
          sourceKeys: [`tailored:${row.id}`],
        })
      ) {
        tailored++;
      }
    }
  }

  // 3. Originals from corpus_sources (local document files)
  const hasCorpusTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'corpus_sources'").get(),
  );
  if (hasCorpusTable) {
    const sources = listCorpusSources({ kind: "document" }, { db });
    for (const src of sources) {
      if (!src.source || seenFilePaths.has(src.source)) continue;
      if (isExcludedText(src.source)) {
        excluded++;
        continue;
      }
      seenFilePaths.add(src.source);
      const ext = path.extname(src.source).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.has(ext)) {
        excluded++;
        continue;
      }
      try {
        const stat = fs.lstatSync(src.source);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > maxFileBytes) {
          excluded++;
          continue;
        }
        const bytes = fs.readFileSync(src.source);
        const desiredName = sanitizeBasename(path.basename(src.source), "document", ext);
        if (
          tryAddFile({
            bytes,
            desiredName,
            kind: "original",
            sourceKeys: [src.source, path.basename(src.source), ...(src.contentHash ? [src.contentHash] : [])],
          })
        ) {
          originals++;
        }
      } catch {
        excluded++;
      }
    }
  }

  return { files, resumes, tailored, originals, excluded };
}

function collectProfile(
  db: DatabaseSync,
  files: PreparedFile[],
): { roles: ExportRole[]; items: ExportItem[]; excluded: number; unverifiedLinks: number } {
  ensureCareerGraphSchema(db);
  const allNodes = listCareerNodes({}, { db });
  const allEdges = listCareerEdges({}, { db });
  const nodeById = new Map<number, CareerNode>(allNodes.map((n) => [n.id, n]));

  // Index exported files by source key for fast evidence lookup.
  const filesByKey = new Map<string, PreparedFile[]>();
  for (const file of files) {
    for (const key of file.sourceKeys) {
      if (!key) continue;
      const list = filesByKey.get(key) ?? [];
      if (!list.includes(file)) list.push(file);
      filesByKey.set(key, list);
    }
  }

  const roles: ExportRole[] = [];
  const items: ExportItem[] = [];
  let excluded = 0;
  let unverifiedLinks = 0;

  const employerFor = (nodeId: number): string | undefined => {
    for (const edge of allEdges) {
      if (edge.fromId === nodeId && (edge.relation === "role_at" || edge.relation === "part_of")) {
        const target = nodeById.get(edge.toId);
        if (target?.kind === "employer" && !isMarkedPrivateOrOther(target.attributes)) {
          return trimMax(target.name, MAX_NAME_LEN);
        }
      }
    }
    return undefined;
  };

  const usedInFor = (nodeId: number): string[] => {
    const names = new Set<string>();
    for (const edge of allEdges) {
      if (edge.fromId === nodeId && edge.relation === "practiced_in") {
        const target = nodeById.get(edge.toId);
        if (target && !isMarkedPrivateOrOther(target.attributes)) {
          names.add(trimMax(target.name, MAX_NAME_LEN));
        }
      } else if (edge.toId === nodeId && edge.relation === "uses_skill") {
        const source = nodeById.get(edge.fromId);
        if (source && !isMarkedPrivateOrOther(source.attributes)) {
          names.add(trimMax(source.name, MAX_NAME_LEN));
        }
      }
    }
    return [...names].slice(0, MAX_LIST_LEN);
  };

  const certSkillsFor = (node: CareerNode): string[] => {
    const names = new Set<string>();
    if (Array.isArray(node.attributes.skills)) {
      for (const s of node.attributes.skills) {
        if (typeof s === "string" && s.trim()) names.add(trimMax(s, MAX_NAME_LEN));
      }
    }
    for (const edge of allEdges) {
      if (edge.fromId === node.id || edge.toId === node.id) {
        const otherId = edge.fromId === node.id ? edge.toId : edge.fromId;
        const other = nodeById.get(otherId);
        if (other?.kind === "skill" && !isMarkedPrivateOrOther(other.attributes)) {
          names.add(trimMax(other.name, MAX_NAME_LEN));
        }
      }
    }
    return [...names].slice(0, MAX_LIST_LEN);
  };

  for (const node of allNodes) {
    if (isMarkedPrivateOrOther(node.attributes) || isExcludedText(node.name) || (node.summary && isExcludedText(node.summary))) {
      excluded++;
      continue;
    }
    const name = trimMax(node.name, MAX_NAME_LEN);
    if (!name) {
      excluded++;
      continue;
    }

    const evidence = listCareerEvidence({ nodeId: node.id }, { db }).filter(backsDirectly);
    if (evidence.some((e) => isExcludedText(e.passage))) {
      excluded++;
      continue;
    }

    // Pick the best passage: prefer one that verifies in an exported file.
    let chosenPassage = "";
    const verifiedIn = new Set<string>();

    for (const ev of evidence) {
      const p = trimMax(ev.passage, MAX_TEXT_LEN);
      if (!p) continue;
      const candidates = new Set<PreparedFile>();
      for (const key of [ev.source, ev.documentHash ?? "", path.basename(ev.source)]) {
        for (const f of filesByKey.get(key) ?? []) candidates.add(f);
      }
      if (candidates.size > 0) {
        let matchedAny = false;
        for (const f of candidates) {
          if (passageInFile(f, p)) {
            if (!chosenPassage) chosenPassage = p;
            if (squeeze(chosenPassage) === squeeze(p)) {
              verifiedIn.add(f.entry.name);
              matchedAny = true;
            }
          }
        }
        if (!matchedAny) unverifiedLinks++;
      }
      if (!chosenPassage) chosenPassage = p;
    }

    if (!chosenPassage) {
      chosenPassage = node.summary ? trimMax(node.summary, MAX_TEXT_LEN) : name;
    }

    const inList = [...verifiedIn].slice(0, MAX_LIST_LEN);
    const { from, to } = normalizeDateRange(
      node.validFrom ?? node.attributes.start,
      node.validTo ?? node.attributes.end,
    );
    const confirmed =
      node.confirmationState === "owner_confirmed" || evidence.some((e) => e.ownerConfirmed)
        ? true
        : node.confirmationState === "proposed"
          ? false
          : undefined;
    const employer = employerFor(node.id);
    const summary = node.summary && trimMax(node.summary, MAX_TEXT_LEN) ? trimMax(node.summary, MAX_TEXT_LEN) : undefined;

    if (node.kind === "role" && employer && !summary) {
      roles.push({
        employer,
        title: name,
        passage: chosenPassage,
        in: inList,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
      });
    } else {
      const usedIn = node.kind === "skill" || node.kind === "concept" || node.kind === "methodology" ? usedInFor(node.id) : [];
      const issuer =
        node.kind === "certification" && typeof (node.attributes.issuer ?? node.attributes.provider) === "string"
          ? trimMax(String(node.attributes.issuer ?? node.attributes.provider), MAX_NAME_LEN)
          : undefined;
      const credentialId =
        node.kind === "certification" && typeof (node.attributes.credentialId ?? node.attributes.credential_id) === "string"
          ? trimMax(String(node.attributes.credentialId ?? node.attributes.credential_id), MAX_NAME_LEN)
          : undefined;
      const skills = node.kind === "certification" ? certSkillsFor(node) : [];

      items.push({
        kind: node.kind,
        name,
        passage: chosenPassage,
        in: inList,
        ...(employer ? { employer } : {}),
        ...(usedIn.length ? { usedIn } : {}),
        ...(summary ? { summary } : {}),
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
        ...(issuer ? { issuer } : {}),
        ...(credentialId ? { credentialId } : {}),
        ...(skills.length ? { skills } : {}),
        ...(confirmed !== undefined ? { confirmed } : {}),
      });
    }
  }

  return { roles, items, excluded, unverifiedLinks };
}

function formatEpisodeTranscript(episode: Episode): string | null {
  const rawTurns = episode.metadata?.transcript;
  if (Array.isArray(rawTurns) && rawTurns.length > 0) {
    const lines: string[] = [];
    for (const raw of rawTurns) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as { speaker?: unknown; text?: unknown };
      if (typeof rec.text !== "string" || !rec.text.trim()) continue;
      const speaker = sanitizeSpeaker(typeof rec.speaker === "string" ? rec.speaker : "Speaker");
      const text = rec.text.replace(/\r\n?/g, " ").replace(/\n+/g, " ").trim();
      if (text) lines.push(`${speaker}: ${text}`);
    }
    return lines.length > 0 ? lines.join("\n") : null;
  }
  if (episode.source === "manual" && episode.metadata?.ownerAuthored === true && episode.body.trim()) {
    const owner = episode.participants.find((p) => p.owner)?.name ?? "Owner";
    const speaker = sanitizeSpeaker(owner);
    const text = episode.body.replace(/\r\n?/g, " ").replace(/\n+/g, " ").trim();
    return text ? `${speaker}: ${text}` : null;
  }
  return null;
}

function collectRecordings(
  db: DatabaseSync,
  maxJsonBytes: number,
): { recordings: PreparedRecording[]; excluded: number } {
  const hasEpisodesTable = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'episodes'").get(),
  );
  if (!hasEpisodesTable) return { recordings: [], excluded: 0 };

  const episodes = listEpisodes({}, { db });
  const usedIds = new Set<string>();
  const recordings: PreparedRecording[] = [];
  let excluded = 0;

  for (const ep of episodes) {
    // Private mail stays out.
    if (ep.source === "mail" || isMarkedPrivateOrOther(ep.metadata)) {
      excluded++;
      continue;
    }
    const text = formatEpisodeTranscript(ep);
    if (!text) continue;
    if (isExcludedText(ep.title) || isExcludedText(text)) {
      excluded++;
      continue;
    }
    const id = sanitizeRecordingId(`${ep.source}-${ep.externalId}`, usedIds);
    const title = trimMax(ep.title, MAX_NAME_LEN) || `Recording ${ep.id}`;
    const at = normalizeIsoTimestamp(ep.occurredAt);
    const doc: ExportRecording = { id, title, text, at };
    const jsonBytes = Buffer.from(`${JSON.stringify(doc)}\n`, "utf8");
    if (jsonBytes.length > maxJsonBytes) {
      excluded++;
      continue;
    }
    recordings.push({ doc, jsonBytes });
  }

  return { recordings, excluded };
}

interface ExportPart {
  files: PreparedFile[];
  roles: ExportRole[];
  items: ExportItem[];
  recordings: PreparedRecording[];
}

function splitIntoParts(
  files: PreparedFile[],
  roles: ExportRole[],
  items: ExportItem[],
  recordings: PreparedRecording[],
  limits: {
    maxFiles: number;
    maxRecordings: number;
    maxProfileEntries: number;
    maxJsonBytes: number;
    maxTotalBytes: number;
  },
): ExportPart[] {
  const fileByName = new Map(files.map((f) => [f.entry.name, f]));

  const emptyPart = (): ExportPart => ({ files: [], roles: [], items: [], recordings: [] });
  const parts: ExportPart[] = [];

  const partSize = (part: ExportPart): number => {
    const uniqueBlobs = new Map<string, number>();
    for (const f of part.files) uniqueBlobs.set(f.entry.hash, f.bytes.length);
    const blobBytes = [...uniqueBlobs.values()].reduce((a, b) => a + b, 0);
    const recBytes = part.recordings.reduce((a, r) => a + r.jsonBytes.length, 0);
    const profileBytes = Buffer.byteLength(JSON.stringify({ roles: part.roles, items: part.items }), "utf8");
    // Conservative manifest overhead estimate.
    const manifestEst = 128 + part.files.length * 160 + part.recordings.length * 64;
    return blobBytes + recBytes + profileBytes + manifestEst;
  };

  const canFit = (part: ExportPart): boolean => {
    if (part.files.length > limits.maxFiles) return false;
    if (part.recordings.length > limits.maxRecordings) return false;
    if (part.roles.length > limits.maxProfileEntries) return false;
    if (part.items.length > limits.maxProfileEntries) return false;
    const profileBytes = Buffer.byteLength(JSON.stringify({ roles: part.roles, items: part.items }), "utf8");
    if (profileBytes > limits.maxJsonBytes) return false;
    return partSize(part) <= limits.maxTotalBytes;
  };

  let current = emptyPart();
  const currentFileNames = new Set<string>();

  const flush = () => {
    if (current.files.length || current.roles.length || current.items.length || current.recordings.length) {
      parts.push(current);
      current = emptyPart();
      currentFileNames.clear();
    }
  };

  const addFileToCurrent = (f: PreparedFile) => {
    if (currentFileNames.has(f.entry.name)) return;
    current.files.push(f);
    currentFileNames.add(f.entry.name);
    if (!canFit(current)) {
      current.files.pop();
      currentFileNames.delete(f.entry.name);
      flush();
      current.files.push(f);
      currentFileNames.add(f.entry.name);
    }
  };

  // Add all files first
  for (const f of files) addFileToCurrent(f);

  // Add roles, ensuring their referenced files are in the same part
  for (const role of roles) {
    const needed = role.in.map((n) => fileByName.get(n)).filter((f): f is PreparedFile => Boolean(f));
    const addedFiles: PreparedFile[] = [];
    for (const f of needed) {
      if (!currentFileNames.has(f.entry.name)) {
        current.files.push(f);
        currentFileNames.add(f.entry.name);
        addedFiles.push(f);
      }
    }
    current.roles.push(role);
    if (!canFit(current)) {
      current.roles.pop();
      for (const f of addedFiles) {
        current.files.pop();
        currentFileNames.delete(f.entry.name);
      }
      flush();
      for (const f of needed) {
        if (!currentFileNames.has(f.entry.name)) {
          current.files.push(f);
          currentFileNames.add(f.entry.name);
        }
      }
      current.roles.push(role);
    }
  }

  // Add items, ensuring their referenced files are in the same part
  for (const item of items) {
    const needed = item.in.map((n) => fileByName.get(n)).filter((f): f is PreparedFile => Boolean(f));
    const addedFiles: PreparedFile[] = [];
    for (const f of needed) {
      if (!currentFileNames.has(f.entry.name)) {
        current.files.push(f);
        currentFileNames.add(f.entry.name);
        addedFiles.push(f);
      }
    }
    current.items.push(item);
    if (!canFit(current)) {
      current.items.pop();
      for (const f of addedFiles) {
        current.files.pop();
        currentFileNames.delete(f.entry.name);
      }
      flush();
      for (const f of needed) {
        if (!currentFileNames.has(f.entry.name)) {
          current.files.push(f);
          currentFileNames.add(f.entry.name);
        }
      }
      current.items.push(item);
    }
  }

  // Add recordings
  for (const rec of recordings) {
    current.recordings.push(rec);
    if (!canFit(current)) {
      current.recordings.pop();
      flush();
      current.recordings.push(rec);
    }
  }

  flush();
  return parts.length > 0 ? parts : [emptyPart()];
}

function writePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function writePrivateFile(filePath: string, body: Buffer | string): void {
  writePrivateDir(path.dirname(filePath));
  fs.writeFileSync(filePath, body, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function writePart(
  partDir: string,
  part: ExportPart,
  writtenAt: string,
  beforeManifest?: (partDir: string) => void,
): void {
  writePrivateDir(partDir);

  // 1. Write original/resume blobs (deduplicated by hash)
  const writtenBlobs = new Set<string>();
  for (const file of part.files) {
    if (writtenBlobs.has(file.entry.hash)) continue;
    writePrivateFile(path.join(partDir, "files", file.entry.hash), file.bytes);
    writtenBlobs.add(file.entry.hash);
  }

  // 2. Write recordings
  for (const rec of part.recordings) {
    writePrivateFile(path.join(partDir, "recordings", `${rec.doc.id}.json`), rec.jsonBytes);
  }

  // 3. Write profile.json
  const profileDoc: ExportProfile = { roles: part.roles, items: part.items };
  writePrivateFile(path.join(partDir, "profile.json"), `${JSON.stringify(profileDoc, null, 2)}\n`);

  // Optional hook for testing mid-export interruption before manifest is written.
  if (beforeManifest) beforeManifest(partDir);

  // 4. Write manifest.json LAST so an interrupted export leaves no manifest.
  const manifest: ManifestDoc = {
    format: SOSIA_EXPORT_FORMAT,
    writtenAt,
    files: part.files.map((f) => f.entry),
    recordings: part.recordings.map((r) => r.doc.id),
  };
  const manifestPath = path.join(partDir, "manifest.json");
  const tmpPath = path.join(partDir, `.manifest.tmp-${process.pid}`);
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, manifestPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Exports GigRadar's gathered material (resumes, tailored resumes, originals,
 * career graph profile, and recording transcripts) into `outDir` in Sosia's
 * format-1 hand-over layout.
 */
export function exportForSosia(outDir: string, opts: ExportForSosiaOptions = {}): ExportCounts {
  const targetDir = path.resolve(outDir);
  if (!outDir.trim()) throw new SosiaExportError("invalid_output_dir", 1);

  const limits = {
    maxFiles: opts.limits?.maxFiles ?? MAX_FILES_PER_EXPORT,
    maxRecordings: opts.limits?.maxRecordings ?? MAX_RECORDINGS_PER_EXPORT,
    maxProfileEntries: opts.limits?.maxProfileEntries ?? MAX_PROFILE_ENTRIES_PER_EXPORT,
    maxJsonBytes: opts.limits?.maxJsonBytes ?? MAX_JSON_BYTES,
    maxFileBytes: opts.limits?.maxFileBytes ?? MAX_FILE_BYTES,
    maxTotalBytes: opts.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES,
  };

  const db = opts.db ?? getDb();
  const rawConfig = opts.rawConfig !== undefined ? opts.rawConfig : (readRawConfig() as Record<string, unknown> | null);

  const fileResult = collectFiles(db, rawConfig, limits.maxFileBytes);
  const profileResult = collectProfile(db, fileResult.files);
  const recordingResult = collectRecordings(db, limits.maxJsonBytes);

  const parts = splitIntoParts(
    fileResult.files,
    profileResult.roles,
    profileResult.items,
    recordingResult.recordings,
    limits,
  );

  const counts: ExportCounts = {
    parts: parts.length,
    files: fileResult.files.length,
    resumes: fileResult.resumes,
    tailored: fileResult.tailored,
    originals: fileResult.originals,
    roles: profileResult.roles.length,
    items: profileResult.items.length,
    recordings: recordingResult.recordings.length,
    excluded: fileResult.excluded + profileResult.excluded + recordingResult.excluded,
    unverifiedLinks: profileResult.unverifiedLinks,
    dryRun: opts.dryRun === true,
  };

  if (opts.dryRun) return counts;

  const baseTime = opts.now ? new Date(opts.now).getTime() : Date.now();
  if (Number.isNaN(baseTime)) throw new SosiaExportError("invalid_timestamp", 1);

  if (parts.length === 1) {
    writePart(targetDir, parts[0]!, new Date(baseTime).toISOString(), opts.beforeManifest);
  } else {
    writePrivateDir(targetDir);
    for (let i = 0; i < parts.length; i++) {
      const partDir = path.join(targetDir, String(i + 1));
      const writtenAt = new Date(baseTime + i).toISOString();
      writePart(partDir, parts[i]!, writtenAt, opts.beforeManifest);
    }
  }

  return counts;
}
