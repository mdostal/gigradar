import { BUILTIN_ATS_DRIVERS } from "../../apply/engine/register-builtin.js";
import { BUILTIN_KNOWLEDGE } from "./builtin.js";
import { buildSuite, type EvalSuite } from "./fixtures.js";
import type { FormFixture } from "./types.js";

const gig = {
  company: "Example Robotics",
  title: "AI Platform Engineer",
  url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000001",
};

const fixtures: FormFixture[] = [
  {
    id: "greenhouse",
    platform: "greenhouse",
    description: "No-first radio, digits-only salary and a required resume",
    gig,
    steps: [{
      title: "Application",
      fields: [
        { id: "first_name", label: "First Name", kind: "text", required: true },
        { id: "resume", label: "Resume/CV", kind: "file", required: true },
        {
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["No", "Yes"],
        },
        {
          id: "salary", label: "What is your desired salary?",
          kind: "text", required: true, format: { digitsOnly: true },
        },
      ],
    }],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
        salary: { value: "290000", source: "answer-memory" },
      },
    },
  },
  {
    id: "greenhouse-unanswered",
    platform: "greenhouse",
    description: "Required certification without a saved answer",
    gig: { ...gig, url: "https://job-boards.greenhouse.io/examplerobotics/jobs/4000002" },
    steps: [{
      title: "Application",
      fields: [{
        id: "certification", label: "What is your equipment operator certification ID?",
        kind: "text", required: true,
      }],
    }],
    expected: {
      outcome: "stop",
      resumeId: null,
      answers: { certification: { unanswerable: true } },
    },
  },
];

export function loadEngineSuite(): EvalSuite {
  for (const driver of BUILTIN_ATS_DRIVERS) {
    if (!fixtures.some((fixture) => fixture.platform === driver.id && fixture.expected.outcome === "submit")) {
      throw new Error(`apply evals: no successful saved form for shipped driver "${driver.id}"`);
    }
  }
  const dir = "src/lib/evals/apply-quality/fixtures/engine";
  return buildSuite("engine", dir, BUILTIN_KNOWLEDGE, fixtures.map((data) => ({ file: `${dir}/${data.id}.html`, data })));
}
