"use server";

// Server actions for /apply. Each is a plain <form action> target: the page
// has no client state, so a failed action throws and the route's error
// boundary (error.tsx) says what usually causes it. Next.js does not pass a
// server error's message to the browser in production.
import { revalidatePath } from "next/cache";
import { answerNeeded, markApplicationSent, requeueApplication } from "@/lib/apply/apply-loop";
import { dismissNeedsAnswer, getApplyItem } from "@/lib/store";
import { coverLetterSettingsSchema, recommendCoverLetter } from "@/lib/apply/cover-letter";
import { generateDraft } from "@/lib/apply/draft";
import { draftCareerFacts, SosiaOwnsCareerFactsError } from "@/lib/sosia/switch";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { readRawConfig, saveConfig } from "@/lib/config/save";
import { listConfirmedDraftAnswers } from "@/lib/content/answer-sources";
import { reviewSentences, UNVERIFIED_CLAIM_REASONS } from "@/lib/content/review";
import { listCoverLetterSettings, saveCoverLetterSettings } from "@/lib/store/cover-letters";
import { listAvoidedDraftPhrases } from "@/lib/store/draft-learning";
import type { Config } from "@/lib/types";
import { coverLetterPosting, coverLetterResume, coverLetterSettings, readCoverLetterConfig } from "./cover-letter-context";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

function positiveInt(value: FormDataEntryValue | null, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what}: not a valid id`);
  return n;
}

/** Saves the owner's answer to answer memory, closes the question and requeues what waited on it. */
export async function answerNeededAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const id = positiveInt(formData.get("id"), "needs-answer");
  const answer = String(formData.get("answer") ?? "").trim();
  if (!answer) throw new Error("Type an answer first.");
  if (answer.length > 5000) throw new Error("That answer is too long (5000 characters at most).");
  const topic = String(formData.get("topic") ?? "").trim();
  answerNeeded(id, { answer, topic: topic || undefined });
  revalidatePath("/apply");
}

/** Closes a question without answering it. The applications waiting on it stay parked. */
export async function dismissNeededAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  dismissNeedsAnswer(positiveInt(formData.get("id"), "needs-answer"));
  revalidatePath("/apply");
}

/**
 * Puts a parked application back in the queue. For one that may already
 * have been sent, pressing this is the owner saying it was not.
 */
export async function requeueApplyItemAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  requeueApplication(positiveInt(formData.get("id"), "apply queue"));
  revalidatePath("/apply");
}

/** The owner sent it by hand, or checked the site and it went through: recorded, never sent again. */
export async function markSentAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  markApplicationSent(positiveInt(formData.get("id"), "apply queue"));
  revalidatePath("/apply");
  revalidatePath("/applied");
}

/** Turns per-application resume tailoring on or off (`apply.tailorResumePerApplication`). */
export async function setResumeTailoringAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const apply = (readRawConfig() as { apply?: Config["apply"] }).apply;
  const saved = saveConfig({ apply: { ...apply, tailorResumePerApplication: formData.get("enabled") === "true" } });
  if (!saved.ok) throw new Error(saved.error);
  revalidatePath("/apply");
}

export async function saveLetterSettingsAction(formData: FormData): Promise<void> {
  enterProfile(await renderedProfile());
  const choice = formData.get("override");
  const settings = coverLetterSettingsSchema.parse({
    override: choice === "" ? null : choice,
    form: formData.get("form"),
    interested: formData.get("interested") === "on",
    recipient: formData.get("recipient"),
  });
  if (!saveCoverLetterSettings(positiveInt(formData.get("id"), "apply queue"), settings)) {
    throw new Error("This application is no longer in the queue.");
  }
  revalidatePath("/apply");
}

export async function draftCoverLetterAction(id: number): Promise<{ text?: string; error?: string; warnings?: string[] }> {
  enterProfile(await renderedProfile());
  const item = getApplyItem(id);
  if (!item || item.state === "done") return { error: "This application is no longer in the queue." };

  const config = readCoverLetterConfig();
  if (!config) return { error: "Complete your profile in Config to draft a cover letter." };
  const credential = resolveLlmCredential();
  if (!credential) return { error: "Set up a drafting provider in Config first." };

  const posting = coverLetterPosting(item);
  const settings = coverLetterSettings(item, listCoverLetterSettings().get(id));
  const resume = await coverLetterResume(item, config);
  const recommendation = recommendCoverLetter(settings, posting, item.platform, config.profile, config.applicationTerms, resume.text);
  const choice = settings.override ?? recommendation.choice;
  if (choice === "skip") return { error: "Choose Write or Short note to draft for this application." };

  try {
    // so-25: once Sosia owns the career facts the letter is written from Sosia's, or not at all.
    const facts = await draftCareerFacts(posting, config);
    const draft = await generateDraft(
      posting, config.profile, config.applyProfile ?? { email: "" }, credential,
      "cover-letter", resume.id, undefined, config.content ?? {}, listConfirmedDraftAnswers(),
      listAvoidedDraftPhrases(), undefined,
      { recipient: choice === "short note" ? settings.recipient || "[Recipient name]" : undefined },
      config.outbound, undefined, facts?.requirements,
    );
    if (!draft.grounding) return { error: "The draft could not be checked against your saved evidence." };
    const unverified = new Set(draft.grounding.warnings.filter(({ reason }) => UNVERIFIED_CLAIM_REASONS.has(reason)).map(({ sentence }) => sentence));
    const text = reviewSentences({ coverText: draft.coverText, answers: {} })
      .map(({ sentence }) => unverified.has(sentence) ? "[Add a verified detail.]" : sentence)
      .join(" ");
    const warnings = [...draft.warnings ?? []];
    if (draft.sanitizedChanges?.length) warnings.push("Text normalized for delivery. Review the wording before use.");
    return text ? { text, warnings } : { error: "The provider returned an empty letter. Try drafting again." };
  } catch (error) {
    if (error instanceof SosiaOwnsCareerFactsError) return { error: error.message };
    return { error: "Could not draft the letter. Check your drafting provider and try again." };
  }
}
