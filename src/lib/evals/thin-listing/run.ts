// Thin-listing evals (PANT-3062), run with `npm run eval:apply`. A gig with no
// description (or one the career graph backs nothing in) is not tailored: it
// falls back to the resume the owner's rules pick for it, a teaching listing
// gets the teaching variant through its role family, and the draft prompt
// tells the model to keep the letter about the role instead of reciting the
// resume. A listing the graph does back is still tailored.
import { generateDraft } from "../../apply/draft.js";
import { chooseResume } from "../../apply/resume-choice.js";
import { tailoringFallbackReason } from "../../documents/tailored-resume.js";
import { addCareerEvidence, upsertCareerNode } from "../../store/career-graph.js";
import { openIsolatedDb } from "../../store/db.js";

const PROFILE = {
  resumes: [
    { id: "general", label: "General", path: "general.pdf", uploadedAt: "2026-01-01T00:00:00.000Z" },
    { id: "teaching", label: "Teaching", path: "teaching.pdf", uploadedAt: "2026-01-01T00:00:00.000Z" },
  ],
  resumeRules: [{ roleFamily: "teaching" as const, resumeId: "teaching" }],
  defaultResumeId: "general",
};

const RICH = "We need an engineer to run our Kafka event pipelines and TypeScript services. ".repeat(4);

const FIXTURES = [
  { id: "no-description-teaching", title: "Adjunct Faculty, Computer Science", description: "", resumeId: "teaching", tailors: false, thin: true },
  { id: "no-description-general", title: "Staff Software Engineer", description: "", resumeId: "general", tailors: false, thin: true },
  { id: "unbacked-description", title: "Staff Software Engineer", description: "Own our Haskell compiler and COBOL batch jobs. ".repeat(6), resumeId: "general", tailors: false, thin: false },
  { id: "backed-description", title: "Staff Software Engineer", description: RICH, resumeId: "general", tailors: true, thin: false },
];

const THIN_MARK = "The listing says little about the role.";

/** The draft prompt the model would get for this listing, captured from a stub that stops before any reply. */
async function draftPrompt(fixture: (typeof FIXTURES)[number]): Promise<string> {
  let prompt = "";
  const stop = new Error("prompt captured");
  try {
    await generateDraft(
      { title: fixture.title, description: fixture.description, sourceId: "synthetic", externalId: fixture.id, url: `https://example.invalid/${fixture.id}` },
      { name: "Robin Vale", roles: [], skills: [], timezone: "UTC" },
      { email: "robin@example.invalid" },
      { kind: "claude-code-harness" },
      "form-fields", null, undefined, {}, [], [],
      {
        listContent: () => [],
        careerGraph: () => [],
        request: async (_schema, blocks) => {
          prompt = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
          throw stop;
        },
      },
    );
  } catch (error) {
    if (error !== stop) throw error;
  }
  return prompt;
}

export async function runThinListingEvals() {
  const db = openIsolatedDb();
  try {
    for (const skill of ["Kafka", "TypeScript"]) {
      const node = upsertCareerNode({ kind: "skill", name: skill }, { db });
      addCareerEvidence({ nodeId: node.id }, { sourceKind: "document", source: "resume.pdf", passage: `Built production systems with ${skill}.` }, { db });
    }
    const results = [];
    for (const fixture of FIXTURES) {
      const reason = tailoringFallbackReason(fixture, { db });
      const prompt = await draftPrompt(fixture);
      const checks = {
        fallback: (reason === null) === fixture.tailors,
        variant: chooseResume(fixture, PROFILE).resumeId === fixture.resumeId,
        draftPrompt: prompt.includes(THIN_MARK) === fixture.thin,
      };
      results.push({ id: fixture.id, reason, checks, pass: Object.values(checks).every(Boolean) });
    }
    return { results, passed: results.filter(({ pass }) => pass).length };
  } finally {
    db.close();
  }
}

export type ThinListingEvalReport = Awaited<ReturnType<typeof runThinListingEvals>>;
