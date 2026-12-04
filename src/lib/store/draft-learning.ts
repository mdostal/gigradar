import { saveCorrectedDraftAnswer } from "../content/answer-sources.js";
import { editedGrounding } from "../content/review.js";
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

function draftText(draft: Pick<DraftContent, "coverText" | "answers">): string {
  return [draft.coverText, ...Object.values(draft.answers)].map((text) => text.trim()).filter(Boolean).join("\n\n");
}

export function saveApplicantDraftEdit(
  gigKey: string,
  edit: Pick<DraftContent, "coverText" | "answers">,
  { db = getDb() }: DbOption = {},
): void {
  withTransaction(db, () => {
    const draft = getDraft(gigKey, { db });
    if (!draft) throw new Error(`gigradar drafts: no draft found for gig "${gigKey}".`);
    if (draft.status !== "draft") throw new Error(`Cannot edit a draft with status "${draft.status}".`);

    const { coverText, answers } = draft.content;
    const changed = edit.coverText !== coverText || JSON.stringify(edit.answers) !== JSON.stringify(answers);
    if (!changed) return;

    const original = draft.content.originalWording ?? { coverText, answers };
    const revisedPhrases = phrases(draftText(edit));
    db.prepare("DELETE FROM draft_phrase_removals WHERE gig_key = ?").run(gigKey);
    const recordRemoval = db.prepare("INSERT INTO draft_phrase_removals (gig_key, phrase) VALUES (?, ?)");
    for (const phrase of phrases(draftText(original))) {
      if (!revisedPhrases.has(phrase)) recordRemoval.run(gigKey, phrase);
    }
    for (const [question, answer] of Object.entries(edit.answers)) {
      if (answer.trim() !== answers[question]?.trim()) saveCorrectedDraftAnswer(db, question, answer);
    }
    saveDraft(gigKey, {
      ...draft.content,
      coverText: edit.coverText,
      answers: edit.answers,
      originalWording: original,
      ...(draft.content.grounding ? { grounding: editedGrounding() } : {}),
    }, { db, now: draft.generatedAt });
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
    const original = draft?.content.originalWording;
    if (!draft || !original || (draft.status !== "approved" && draft.status !== "submitted")) {
      throw new Error("Approve an edited draft before adding it to your library.");
    }
    if (JSON.stringify(draft.content) !== JSON.stringify(expectedContent)) {
      throw new Error("This draft changed. Reload it before adding it to your library.");
    }
    const text = draftText(draft.content);
    if (!text || text === draftText(original)) throw new Error("This draft has no edited writing to save.");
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
