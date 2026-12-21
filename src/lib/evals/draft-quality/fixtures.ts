import type { DraftContent, DraftFormat } from "../../types.js";
import type { ContentItem } from "../../content/schema.js";

export type DraftText = Pick<DraftContent, "coverText" | "answers">;

interface Fixture {
  id: string;
  title: string;
  prompt: string;
  format: DraftFormat;
  library: ContentItem[];
  adapted: DraftText;
  baseline: DraftText;
  // Every expected sentence is annotated, including non-claims and their position.
  expected: Array<{ question: string | null; sentence: string; quote?: string }>;
}

function item(id: string, text: string, useFor: ContentItem["useFor"]): ContentItem {
  return { id, title: id, text, useFor, kind: "application", source: id, hash: id,
    date: "2026-01-01", tags: [], enabled: true, neverQuote: useFor === "voice" };
}

const surveyQuestion = "What did you map?";
const archiveQuestion = "What did you catalog?";

export const fixtures: readonly Fixture[] = [
  {
    id: "lake-survey",
    title: "Lake survey assistant",
    prompt: `Write a short cover message and answer: ${surveyQuestion}`,
    format: "cover-letter",
    library: [
      item("survey-voice", "Check the chart. Read the tide. Mark the route.", "voice"),
      item("survey-evidence", "During the lake survey, I mapped three coves and logged the shoreline depths.", "evidence"),
    ],
    adapted: { coverText: "Thanks for reading. Can we meet to plan the survey?", answers: { [surveyQuestion]: "I mapped three coves." } },
    baseline: {
      coverText: "I would welcome the opportunity to discuss how my experience could contribute to the success of your upcoming engagement.",
      answers: { [surveyQuestion]: "I would be delighted to elaborate on the details of my background in a conversation at your earliest convenience." },
    },
    expected: [
      { question: null, sentence: "Thanks for reading." },
      { question: null, sentence: "Can we meet to plan the survey?" },
      { question: surveyQuestion, sentence: "I mapped three coves.", quote: "I mapped three coves" },
    ],
  },
  {
    id: "archive-catalog",
    title: "Archive catalog assistant",
    prompt: `Submit a personal statement and answer: ${archiveQuestion}`,
    format: "form-fields",
    library: [
      item("archive-voice", "Before you leave the room, check the label on each shelf and write down anything that needs a second look.", "voice"),
      item("archive-evidence", "The archive catalog contains fourteen glass negatives that I cataloged by photographer and date.", "evidence"),
    ],
    adapted: {
      coverText: "Could we schedule a short call to decide which collection to catalog first and how to label each photograph?",
      answers: { [archiveQuestion]: "I cataloged fourteen glass negatives, and I used both the name of the photographer and the date to describe each one." },
    },
    baseline: { coverText: "Happy to talk.", answers: { [archiveQuestion]: "Let's discuss." } },
    expected: [
      { question: null, sentence: "Could we schedule a short call to decide which collection to catalog first and how to label each photograph?" },
      { question: archiveQuestion, sentence: "I cataloged fourteen glass negatives, and I used both the name of the photographer and the date to describe each one.",
        quote: "fourteen glass negatives that I cataloged by photographer and date" },
    ],
  },
];
