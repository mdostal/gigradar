import { createHash } from "node:crypto";
import { ResumeMismatchError } from "../apply/resume-choice.js";
import { loadResume } from "../documents/resume-store.js";
import type { ApplyProfileConfig, DraftContent, Gig, ResumeRecord } from "../types.js";

export interface ResumeAttachment {
  fileName: string;
  data: Buffer;
  mediaType: string;
}

export interface ApplicationReview {
  /** Read the single attached resume's file name from the site's current review screen; null when the screen shows none. */
  readResumeFileName(): Promise<string | null>;
  /** Click submit from that same screen and return the observed confirmation. Success is only a real, observed post-submit state; throw otherwise. */
  submit(): Promise<SubmitResult>;
  close?(): Promise<void>;
}

/**
 * The plugin contract a real, live submission automation implements. It
 * mirrors the `Source` registry (src/lib/sources/source.ts) and knows
 * nothing about trust or rules (src/lib/apply/autofire.ts).
 *
 * Submitting is two steps so the resume can be checked in between:
 * `prepare()` fills the application and stops on the site's review screen;
 * `submitReviewedApplication()` reads the attached file name from that
 * screen and only then calls `review.submit()`. Both run only through
 * `attemptSubmit()` (src/lib/apply/submit-runner.ts), after a passing
 * `evaluateAutoFire()` decision.
 */
export interface SubmitAdapter {
  /** Stable id matching the fetch-side source. */
  id: string;
  /**
   * Select a previously uploaded attachment with this exact name, or upload
   * its bytes, then navigate to review. `attachment` is null when no resume
   * is stored: attach nothing, and remove any file the site preselected.
   * Throw a specific error on any failure; never return a fake review.
   */
  prepare(gig: Gig, draft: DraftContent, profile: ApplyProfileConfig, attachment: ResumeAttachment | null): Promise<ApplicationReview>;
}

export interface SubmitResult {
  ok: true;
  confirmation: string;
  resumeUsed?: string;
  coverLetterUsed?: string | false;
  answerSetUsed?: string;
  answersUsed?: Record<string, string>;
}

/** Include the content fingerprint so two versions with the same original filename cannot be confused. */
export function readResumeAttachment(resume: ResumeRecord): ResumeAttachment {
  const file = loadResume(resume.path);
  if (!file) throw new ResumeMismatchError(`the stored resume "${resume.label}" could not be read`);
  const fingerprint = createHash("sha256").update(file.data).digest("hex").slice(0, 24);
  const extension = file.mediaType === "application/pdf" ? "pdf" : "txt";
  return { ...file, fileName: `gigradar-${fingerprint}.${extension}` };
}

export async function submitReviewedApplication(
  adapter: SubmitAdapter,
  gig: Gig,
  draft: DraftContent,
  profile: ApplyProfileConfig,
  attachment: ResumeAttachment | null,
  beforeSubmit?: () => void,
): Promise<SubmitResult> {
  const review = await adapter.prepare(gig, draft, profile, attachment);
  try {
    const shown = await review.readResumeFileName();
    const found = shown?.trim() || null;
    const expected = attachment?.fileName ?? null;
    if (found !== expected) {
      throw new ResumeMismatchError(`expected ${expected ? `"${expected}"` : "no resume"} on the review page, found ${found ? `"${found}"` : "no readable resume"}`);
    }
    beforeSubmit?.();
    return await review.submit();
  } finally {
    try {
      await review.close?.();
    } catch (error) {
      console.warn("gigradar: could not close the application review", error);
    }
  }
}

const registry = new Map<string, SubmitAdapter>();

export function registerSubmitAdapter(adapter: SubmitAdapter): void {
  if (registry.has(adapter.id)) throw new Error(`duplicate submit adapter id: ${adapter.id}`);
  registry.set(adapter.id, adapter);
}

export function getSubmitAdapter(id: string): SubmitAdapter | undefined {
  return registry.get(id);
}

export function listSubmitAdapters(): SubmitAdapter[] {
  return [...registry.values()];
}
