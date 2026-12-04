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
  /** Read the single attached resume from the site's current review screen. */
  readResumeFileName(): Promise<string | null>;
  /** Click submit from that same screen and return the observed confirmation. */
  submit(): Promise<SubmitResult>;
  close?(): Promise<void>;
}

export interface SubmitAdapter {
  /** Stable id matching the fetch-side source. */
  id: string;
  /** Select a previously uploaded attachment with this exact name, or upload its bytes, then navigate to review. */
  prepare(gig: Gig, draft: DraftContent, profile: ApplyProfileConfig, attachment: ResumeAttachment): Promise<ApplicationReview>;
}

export interface SubmitResult {
  ok: true;
  confirmation: string;
  resumeUsed?: string;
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
  attachment: ResumeAttachment,
): Promise<SubmitResult> {
  const review = await adapter.prepare(gig, draft, profile, attachment);
  try {
    const shown = await review.readResumeFileName();
    if (shown?.trim() !== attachment.fileName) {
      throw new ResumeMismatchError(`expected "${attachment.fileName}" on the review page, found ${shown ? `"${shown}"` : "no readable resume"}`);
    }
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
