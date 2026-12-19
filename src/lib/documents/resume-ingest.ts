// Taking a resume from a local file and removing a stored one: the logic
// behind the MCP server's ingest_resume / remove_resume (PANT-1558), for a
// T3 thread where the resume or LinkedIn PDF arrives as a question
// attachment (a local path) rather than a dashboard upload.
//
// The file is read once, stored encrypted through saveResume() and linked
// into applyProfile.resumes; its text never comes back to the caller, and
// neither does the stored path. Extraction (roles and skills) uses the
// same extractProfile() the dashboard's "Extract from resume" button does.
import fs from "node:fs";
import path from "node:path";
import type { LlmCredential } from "../config/env-store.js";
import { readRawConfig, saveConfig } from "../config/save.js";
import { extractProfile } from "../profile-ingestion/extract.js";
import type { ResumeRecord } from "../types.js";
import { deleteResume, getResumePath, newResumeId, saveResume } from "./resume-store.js";

/** Bigger than any real resume, small enough to keep a mistaken path from reading a disk image. */
export const MAX_RESUME_BYTES = 10 * 1024 * 1024;

const MEDIA_TYPES: Record<string, string> = { ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/plain" };

export interface IngestResumeInput {
  /** Absolute path to the attachment: a .pdf, .txt or .md file. */
  path: string;
  /** Shown in list_resumes; defaults to the file name. */
  label?: string;
  /** The email applications go out under; required (once) to link a resume when applyProfile has none yet. */
  email?: string;
}

export interface IngestResumeResult {
  /** The file is stored encrypted and linked in applyProfile.resumes. */
  resumeSaved: boolean;
  resume?: { id: string; label: string; uploadedAt: string };
  /** Why it wasn't stored, when `resumeSaved` is false. Nothing is left on disk in that case. */
  resumeNotSavedReason?: string;
  /** Roles and skills read from the resume, for the agent to propose as a profile edit. Absent when extraction was skipped. */
  extracted?: { roles: string[]; skills: string[]; warnings: string[] };
  /** Why extraction was skipped (no LLM credential) or failed. */
  extractionSkippedReason?: string;
}

function readResumeFile(filePath: string): { data: Buffer; mediaType: string; fileName: string } {
  if (!path.isAbsolute(filePath)) throw new Error("ingest_resume: path must be an absolute path to the attached file.");
  const mediaType = MEDIA_TYPES[path.extname(filePath).toLowerCase()];
  if (!mediaType) throw new Error("ingest_resume: only .pdf, .txt and .md files are accepted.");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    throw new Error("ingest_resume: no file at that path.");
  }
  if (!stat.isFile()) throw new Error("ingest_resume: that path is not a regular file.");
  if (stat.size === 0) throw new Error("ingest_resume: the file is empty.");
  if (stat.size > MAX_RESUME_BYTES) throw new Error(`ingest_resume: the file is over ${MAX_RESUME_BYTES / 1024 / 1024} MB.`);
  const data = fs.readFileSync(filePath);
  if (mediaType === "application/pdf" && data.subarray(0, 5).toString("latin1") !== "%PDF-") {
    throw new Error("ingest_resume: the file has a .pdf name but isn't a PDF.");
  }
  return { data, mediaType, fileName: path.basename(filePath) };
}

function rawApplyProfile(): Record<string, unknown> {
  const raw = readRawConfig();
  return typeof raw.applyProfile === "object" && raw.applyProfile !== null ? { ...(raw.applyProfile as Record<string, unknown>) } : {};
}

function storedResumes(applyProfile: Record<string, unknown>): ResumeRecord[] {
  return Array.isArray(applyProfile.resumes) ? (applyProfile.resumes as ResumeRecord[]) : [];
}

/** Stores and links the resume (when an email is known), and extracts roles and skills (when a credential is given). */
export async function ingestResumeFile(input: IngestResumeInput, credential: LlmCredential | undefined): Promise<IngestResumeResult> {
  const file = readResumeFile(input.path);
  const result: IngestResumeResult = { resumeSaved: false };

  if (credential) {
    try {
      const extracted = await extractProfile(
        file.mediaType === "application/pdf" ? { resumeFile: { data: file.data, mediaType: file.mediaType } } : { resumeText: file.data.toString("utf8") },
        credential,
      );
      result.extracted = extracted;
    } catch (e) {
      result.extractionSkippedReason = `Reading roles and skills from the resume failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  } else {
    result.extractionSkippedReason = "No LLM credential is set up, so roles and skills weren't read from the resume. Ask the user for them instead.";
  }

  const applyProfile = rawApplyProfile();
  const email = typeof applyProfile.email === "string" && applyProfile.email.trim() !== "" ? applyProfile.email : input.email?.trim();
  if (!email) {
    result.resumeNotSavedReason = "Storing a resume needs the email applications go out under: ask the user for it, then call ingest_resume again with `email`.";
    return result;
  }

  const existing = storedResumes(applyProfile);
  const saved = saveResume(file.data, file.mediaType, newResumeId());
  const record: ResumeRecord = {
    id: saved.id,
    label: input.label?.trim() || file.fileName || `Resume ${existing.length + 1}`,
    path: saved.path,
    uploadedAt: new Date().toISOString(),
  };
  const saveResult = saveConfig({ applyProfile: { ...applyProfile, email, resumes: [...existing, record] } });
  if (!saveResult.ok) {
    // Never leave an encrypted file no record points at.
    deleteResume(saved.path);
    result.resumeNotSavedReason = saveResult.error;
    return result;
  }
  result.resumeSaved = true;
  result.resume = { id: record.id, label: record.label, uploadedAt: record.uploadedAt };
  return result;
}

/**
 * Deletes one stored resume's file and drops its record (every other
 * resume is kept). Refused while a resume rule or defaultResumeId names
 * it, so the user re-points those (save_resume_rules) first. An id with no
 * record still cleans up the legacy single-resume file.
 */
export function removeStoredResume(resumeId: string): { removed: boolean } {
  const applyProfile = rawApplyProfile();
  const existing = storedResumes(applyProfile);
  const record = existing.find((r) => r.id === resumeId);
  const rules = Array.isArray(applyProfile.resumeRules) ? (applyProfile.resumeRules as { resumeId?: unknown }[]) : [];
  if (applyProfile.defaultResumeId === resumeId || rules.some((rule) => rule.resumeId === resumeId)) {
    throw new Error(`remove_resume: resume "${resumeId}" is used by the resume rules; point those at another resume (save_resume_rules) first.`);
  }
  if (record) {
    const saveResult = saveConfig({ applyProfile: { ...applyProfile, resumes: existing.filter((r) => r.id !== resumeId) } });
    if (!saveResult.ok) throw new Error(saveResult.error);
  }
  deleteResume(record?.path ?? getResumePath());
  return { removed: record !== undefined };
}
