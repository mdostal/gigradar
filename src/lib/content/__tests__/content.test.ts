import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDb } from "../../store/db.js";
import { addContent, deleteContent, editContent, getContent, listContent } from "../../store/content.js";
import { fetchAndExtractLink } from "../../profile-ingestion/extract.js";
import { ingestContentFile, ingestContentUrl, refreshContentSources } from "../ingest.js";
import { draftContentContext, hasVerbatimReuse, styleProfile } from "../retrieval.js";
import { reviewGrounding } from "../review.js";

vi.mock("../../profile-ingestion/extract.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../profile-ingestion/extract.js")>(),
  fetchAndExtractLink: vi.fn(),
}));

let directory: string;
beforeEach(async () => {
  // A test that timed out keeps running after its afterEach: it can reopen the
  // default DB and leave the connection behind. Start every test with none, so
  // one slow test cannot fail the next with "getDb() already holds a connection".
  closeDb();
  directory = await mkdtemp(join(tmpdir(), "gigradar-content-test-"));
  vi.stubEnv("XDG_DATA_HOME", directory);
  vi.mocked(fetchAndExtractLink).mockReset();
});
afterEach(async () => {
  closeDb();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it("deduplicates imports across runs and preserves per-item controls", async () => {
  const file = join(directory, "release-notes.md");
  await writeFile(file, "We docked the survey craft at dawn.");
  await writeFile(join(directory, "damaged.txt"), Buffer.from([0xff]));
  const sources = [{ type: "folder", path: directory }] as const;
  const first = await refreshContentSources([...sources]);
  expect(first.errors).toHaveLength(1);
  const item = first.items[0]!;
  editContent(item.id, { enabled: false, tags: ["navigation"], neverQuote: true, useFor: "voice" });
  expect((await refreshContentSources([...sources])).items).toEqual([expect.objectContaining({
    id: item.id, enabled: false, tags: ["navigation"], neverQuote: true,
  })]);
  const uploaded = await ingestContentFile("journal.txt", Buffer.from("Checked the weather again."));
  expect(await ingestContentFile("journal.txt", Buffer.from("Checked the weather again."))).toEqual(uploaded);
  deleteContent(item.id);
  expect(getContent(item.id)).toBeUndefined();
  expect(listContent()).toEqual([uploaded]);
});

it("follows same-origin sitemap and page links once", async () => {
  vi.mocked(fetchAndExtractLink)
    .mockResolvedValueOnce({ text: "", links: ["/journal", "https://elsewhere.example/"] })
    .mockResolvedValueOnce({ text: "We docked the survey craft at dawn.", links: ["/journal#heading", "/sitemap.xml"] });
  const result = await ingestContentUrl("https://survey.example/sitemap.xml");
  expect(result.errors).toEqual([]);
  expect(result.items.map(({ source }) => source)).toEqual(["https://survey.example/journal"]);
  expect(vi.mocked(fetchAndExtractLink).mock.calls).toEqual([
    ["https://survey.example/sitemap.xml", true],
    ["https://survey.example/journal", true],
  ]);
});

it("routes enabled role-scoped content to the right prompt with a shared character budget", () => {
  const record = { title: "Survey log", kind: "note" as const };
  const voice = addContent({ ...record, source: "voice", text: "Plot the course. Check the chart.", useFor: "voice" });
  const evidence = addContent({ ...record, source: "evidence", text: "Completed a navigation survey on the lake.", useFor: "evidence", tags: ["navigation"] });
  addContent({ ...record, source: "disabled", text: "Navigation chart for the lake.", enabled: false });
  const context = draftContentContext(listContent(), "lake navigation", "Navigation engineer", { topK: 2, maxChars: 55 });
  expect(context.passages.map(({ id, purpose }) => [id, purpose])).toEqual([[evidence.id, "evidence"], [voice.id, "voice"]]);
  expect(context.passages.map(({ text }) => text).join("")).toHaveLength(55);
  expect(context.style?.wordsPerSentence).toBe(3);
  expect(draftContentContext(listContent(), "lake navigation", "Software engineer").passages.map(({ id }) => id)).toEqual([voice.id]);
});

it("flags made-up claims and forged citations in answers, while associating a real citation with the cover", () => {
  const text = "Our crew mapped a shallow lake for a navigation survey.";
  const passages = [{ id: "log", text, purpose: "evidence" as const, neverQuote: false }];
  const draft = {
    coverText: "I helped map a lake.",
    answers: { "What tools?": "I directed three autonomous submarines." },
  };
  const review = reviewGrounding(draft, passages, new Map([["log", text]]), { assessments: [
    { index: 0, status: "supported", sources: [{ id: "log", quote: "mapped a shallow lake" }] },
    { index: 1, status: "supported", sources: [{ id: "log", quote: "three autonomous submarines" }] },
  ] });
  expect(review.evidenceIds).toEqual(["log"]);
  expect(review.citations[0]).toMatchObject({ sentence: draft.coverText, ids: ["log"] });
  expect(review.warnings).toEqual([{ question: "What tools?", sentence: draft.answers["What tools?"], reason: "unsourced" }]);
});

it.each([
  {
    exemplar: "Check the chart. Read the tide. Mark the route.",
    adapted: "Read the log. Mark the departure. Check the weather.",
    baseline: "I would welcome the opportunity to leverage my extensive experience to contribute to the success of this undertaking.",
  },
  {
    exemplar: "Record the result, include the time of observation, and leave a clear note for the incoming observer.",
    adapted: "List the birds you counted, include the location of each sighting, and explain how you estimated their distance.",
    baseline: "Count birds. Write notes.",
  },
])("scores held-out caption length and reuse against the synthetic no-content baseline", ({ exemplar, adapted, baseline }) => {
  const target = styleProfile([{ text: exemplar }])!.wordsPerSentence;
  const distance = (text: string) => Math.abs(styleProfile([{ text }])!.wordsPerSentence - target);
  expect(distance(adapted)).toBeLessThan(distance(baseline));
  expect(hasVerbatimReuse(adapted, exemplar, 12)).toBe(false);
});

it("flags long reuse and refuses a protected excerpt even across sentences", () => {
  const text = "Check the chart. Then record the bearing and depth before you place the buoy.";
  const draft = { coverText: text, answers: {} };
  const passage = { id: "note", text, purpose: "voice" as const, neverQuote: false };
  expect(reviewGrounding(draft, [passage], new Map(), { assessments: [] }).warnings).toContainEqual(
    expect.objectContaining({ reason: "verbatim" }),
  );
  expect(() => reviewGrounding(draft, [{ ...passage, neverQuote: true }], new Map(), { assessments: [] }))
    .toThrow("Draft repeated protected writing");
});

it("feeds drafts the answers saved in answer memory, keyed by topic", async () => {
  const { getDb } = await import("../../store/db.js");
  const { listConfirmedDraftAnswers } = await import("../answer-sources.js");
  const { rememberAnswer } = await import("../../apply/answer-memory.js");
  const db = getDb();
  expect(listConfirmedDraftAnswers(db)).toEqual([]);
  rememberAnswer({ topic: "Availability", question: "Availability?", answer: "Mondays", savedBy: "owner" }, { db });
  expect(listConfirmedDraftAnswers(db)).toEqual([{ id: "availability", question: "Availability?", answer: "Mondays" }]);
});
