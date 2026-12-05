import { defaultCoverLetterSettings, type CoverLetterSettings } from "@/lib/apply/cover-letter";
import { extractPdfText } from "@/lib/content/ingest";
import { loadResume, pickResume } from "@/lib/documents/resume-store";
import { getDraft, getGig, listNeedsAnswer, type StoredApplyQueueItem, type StoredNeedsAnswer } from "@/lib/store";
import type { Config, Gig } from "@/lib/types";

export function coverLetterPosting(item: StoredApplyQueueItem): Gig {
  return getGig(item.gigKey) ?? {
    sourceId: item.platform, externalId: item.gigKey, title: item.role,
    company: item.company ?? undefined, url: item.url,
  };
}

export function coverLetterSettings(
  item: StoredApplyQueueItem,
  saved: CoverLetterSettings | undefined,
  questions: StoredNeedsAnswer[] = listNeedsAnswer({ status: "open" }),
): CoverLetterSettings {
  const settings = saved ?? defaultCoverLetterSettings;
  if (settings.form !== "unknown") return settings;
  const question = questions.find((question) =>
    /^(?:please (?:upload|enter|paste|provide|attach)\s+(?:(?:a|your)\s+)?)?cover letter\b/i.test(question.question.trim()) &&
    question.gigs.some((gig) => gig.gigKey === item.gigKey && gig.platform === item.platform));
  return question ? { ...settings, form: question.kind === "textarea" ? "text box" : "required" } : settings;
}

export async function coverLetterResume(item: StoredApplyQueueItem, config?: Config, cache = new Map<string, Promise<string | undefined>>()) {
  const resumeId = getDraft(item.gigKey)?.content.resumeId;
  const resume = pickResume(config?.applyProfile?.resumes, resumeId)
    ?? pickResume(config?.applyProfile?.resumes);
  if (!resume) return {};
  if (!cache.has(resume.path)) {
    const file = loadResume(resume.path);
    cache.set(resume.path, file?.mediaType === "application/pdf"
      ? extractPdfText(file.data).catch(() => undefined)
      : Promise.resolve(file?.data.toString("utf8")));
  }
  return { id: resume.id, text: await cache.get(resume.path) };
}
