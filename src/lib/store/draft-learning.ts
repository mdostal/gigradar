import { checkApplication } from "../outbound/application.js";
import { outboundSettings } from "../outbound/settings.js";
import { getGig } from "./gigs.js";
import { saveCorrectedDraftAnswer } from "../content/answer-sources.js";
import { applicationWording, editedApplicationWording, editedGrounding } from "../content/review.js";
import type { DraftContent } from "../types.js";
import { addContent } from "./content.js";
import { getDb, withTransaction } from "./db.js";
import { getDraft, saveDraft } from "./drafts.js";
import type { DbOption } from "./gigs.js";

function phrases(text: string): Set<string> {
  const result = new Set<string>();
  for (const run of text.normalize("NFC").toLowerCase().split(/[^\p{L}\p{N}'’ \t]+/u)) {
    const words = run.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
    for (let i = 0; i + 2 < words.length; i++) {
      result.add(words.slice(i, i + 3).join(" "));
    }
  }
  return result;
}

export function saveApplicantDraftEdit(
  gigKey: string,
  edit: Pick<DraftContent, "coverText" | "answers">,
  { db = getDb() }: DbOption = {},
): Pick<DraftContent, "coverText" | "answers"> {
  // Returns the stored wording: the outbound check may normalize the edit.
  return withTransaction(db, () => {
    const draft = getDraft(gigKey, { db });
    if (!draft) throw new Error(`gigradar drafts: no draft found for gig "${gigKey}".`);
    if (draft.status !== "draft") throw new Error(`Cannot edit a draft with status "${draft.status}".`);

    const { coverText, answers } = draft.content;
    const changed = edit.coverText !== coverText || JSON.stringify(edit.answers) !== JSON.stringify(answers);
    if (!changed && !draft.content.warnings) return { coverText, answers };
    const checked = checkApplication(edit, getGig(gigKey, { db }), outboundSettings());
    edit = checked;

    const original = draft.content.originalWording ?? { coverText, answers };
    const revisedPhrases = phrases(applicationWording(edit));
    db.prepare("DELETE FROM draft_phrase_removals WHERE gig_key = ?").run(gigKey);
    const recordRemoval = db.prepare("INSERT INTO draft_phrase_removals (gig_key, phrase) VALUES (?, ?)");
    for (const phrase of phrases(applicationWording(original))) {
      if (!revisedPhrases.has(phrase)) recordRemoval.run(gigKey, phrase);
    }
    for (const [question, answer] of Object.entries(edit.answers)) {
      if (answer.trim() !== answers[question]?.trim()) saveCorrectedDraftAnswer(db, question, answer);
    }
    saveDraft(gigKey, {
      ...draft.content,
      warnings: undefined, sanitizedChanges: undefined,
      ...checked,
      originalWording: original,
      ...(draft.content.grounding ? { grounding: editedGrounding() } : {}),
    }, { db, now: draft.generatedAt });
    return { coverText: checked.coverText, answers: checked.answers };
  });
}

export function listAvoidedDraftPhrases(db = getDb()): string[] {
  return db.prepare(`
    SELECT phrase FROM draft_phrase_removals GROUP BY phrase
    HAVING count(*) >= 2 ORDER BY count(*) DESC, phrase
  `).all().map((row) => String(row.phrase));
}

export function saveDraftVoiceExemplar(gigKey: string, expectedContent: DraftContent): string {
  const db = getDb();
  return withTransaction(db, () => {
    const draft = getDraft(gigKey, { db });
    if (!draft || (draft.status !== "approved" && draft.status !== "submitted")) {
      throw new Error("Approve an edited draft before adding it to your library.");
    }
    if (JSON.stringify(draft.content) !== JSON.stringify(expectedContent)) {
      throw new Error("This draft changed. Reload it before adding it to your library.");
    }
    const text = editedApplicationWording(draft.content);
    if (!text) throw new Error("This draft has no edited writing to save.");
    return addContent({
      title: "Edited application draft",
      kind: "application",
      source: `Draft: ${gigKey}`,
      text,
      useFor: "voice",
      neverQuote: true,
    }).id;
  });
}
