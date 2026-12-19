import { BUILTIN_ATS_DRIVERS } from "../../apply/engine/register-builtin.js";
import { BUILTIN_KNOWLEDGE } from "./builtin.js";
import { buildSuite, type EvalSuite } from "./fixtures.js";
import { ApplicantKnowledgeSchema, type FormFixture } from "./types.js";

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
        salary: { value: "193400", source: "config" },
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
  {
    id: "ateam",
    platform: "ateam",
    description: "Configured hourly ask and a saved proposal",
    gig: { ...gig, url: "https://platform.a.team/mission/000000000000000000000001" },
    steps: [{
      title: "Proposal",
      fields: [
        { id: "rate", label: "Hourly rate (USD)", kind: "number", required: true },
        { id: "proposal", label: "Proposal", kind: "textarea", required: true, format: { maxLength: 200 } },
      ],
    }],
    expected: {
      outcome: "submit",
      resumeId: null,
      answers: {
        rate: { value: "250", source: "config" },
        proposal: { value: "I build reliable data pipelines.", source: "answer-memory" },
      },
    },
  },
  {
    id: "smartrecruiters",
    platform: "smartrecruiters",
    description: "Digits-only salary entered through the production actuator",
    gig: { ...gig, url: "https://jobs.smartrecruiters.com/oneclick-ui/company/ExampleRobotics/publication/123" },
    steps: [{
      title: "Application",
      fields: [{ id: "salary", label: "What is your desired salary?", kind: "number", required: true, format: { digitsOnly: true } }],
    }],
    expected: {
      outcome: "submit", resumeId: null,
      answers: { salary: { value: "193400", source: "config" } },
    },
  },
  {
    id: "workable",
    platform: "workable",
    description: "Native office select and required resume",
    gig: { ...gig, url: "https://apply.workable.com/example-robotics/j/A1B2C3D4E5/apply/" },
    steps: [{
      title: "Application",
      fields: [
        { id: "first_name", label: "First name", kind: "text", required: true },
        { id: "office", label: "Preferred office", kind: "select", required: true, options: ["West Campus", "East Campus"] },
        { id: "resume", label: "Resume/CV", kind: "file", required: true },
      ],
    }],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        office: { value: "East Campus", source: "answer-memory" },
        resume: { value: "ai-agentic", source: "resume" },
      },
    },
  },
  {
    id: "ashby",
    platform: "ashby",
    description: "Work authorization answered through a Yes/No button group",
    gig: { ...gig, url: "https://jobs.ashbyhq.com/example-robotics/test-role/application" },
    steps: [{
      title: "Application",
      fields: [
        { id: "name", label: "Name", kind: "text", required: true },
        { id: "authorization", label: "Are you legally authorized to work in the United States?", kind: "radio", required: true, options: ["No", "Yes"] },
      ],
    }],
    expected: {
      outcome: "submit",
      resumeId: null,
      answers: {
        name: { value: "Jordan Sample", source: "profile" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
    },
  },
  {
    id: "linkedin-easy-apply",
    platform: "linkedin-easy-apply",
    description: "Multi-step Easy Apply with a required resume verified on review",
    gig: { ...gig, url: "https://www.linkedin.com/jobs/view/8000001/" },
    steps: [
      {
        title: "Contact information",
        fields: [{ id: "first_name", label: "First name", kind: "text", required: true }],
      },
      {
        title: "Resume",
        fields: [{ id: "resume", label: "Resume", kind: "file", required: true }],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
      },
    },
  },
  {
    id: "lever",
    platform: "lever",
    description: "A required custom radio card with No before Yes",
    gig: { ...gig, url: "https://jobs.lever.co/example-robotics/example-posting/apply" },
    steps: [{
      title: "Application",
      fields: [{
        id: "cards[authorization][field0]", label: "Are you legally authorized to work in the United States?",
        kind: "radio", required: true, options: ["No", "Yes"],
      }],
    }],
    expected: {
      outcome: "submit", resumeId: null,
      answers: { "cards[authorization][field0]": { value: "Yes", source: "answer-memory" } },
    },
  },
  {
    id: "ladders",
    platform: "ladders",
    description: "Ladders steps behind an Apply button, with upsell links that must never be clicked",
    gig: { ...gig, url: "https://www.theladders.com/job/ai-platform-engineer-example-robotics_80000001" },
    steps: [
      {
        title: "Contact information",
        fields: [{ id: "first_name", label: "First name", kind: "text", required: true }],
      },
      {
        title: "Upload your resume",
        fields: [{ id: "resume", label: "Resume", kind: "file", required: true }],
      },
      {
        title: "Work eligibility",
        fields: [{
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["No", "Yes"],
        }],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
    },
  },
  {
    id: "indeed",
    platform: "indeed",
    description: "Indeed Apply steps behind Apply now, with a job-alerts box that must stay unticked",
    gig: { ...gig, url: "https://www.indeed.com/viewjob?jk=e0a1b2c3d4e5f607" },
    steps: [
      {
        title: "Add your contact information",
        fields: [{ id: "first_name", label: "First name", kind: "text", required: true }],
      },
      {
        title: "Add a resume for the employer",
        fields: [{ id: "resume", label: "Resume", kind: "file", required: true }],
      },
      {
        title: "Answer these questions from the employer",
        fields: [{
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["No", "Yes"],
        }],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
    },
  },
  {
    // ZipRecruiter's own apply form. 1-Click Apply (one click, no fields)
    // is covered by drivers/__tests__/job-board-apply.test.ts: an eval step
    // needs at least one field.
    id: "ziprecruiter",
    platform: "ziprecruiter",
    description: "ZipRecruiter's own apply form behind Apply, with a partner opt-in that must stay unticked",
    gig: { ...gig, url: "https://www.ziprecruiter.com/c/Example-Robotics/Job/AI-Platform-Engineer/-in-Remote?jid=ExRb0001AbCd" },
    steps: [{
      title: "Apply to Example Robotics",
      fields: [
        { id: "first_name", label: "First name", kind: "text", required: true },
        { id: "resume", label: "Resume", kind: "file", required: true },
        {
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["No", "Yes"],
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
      },
    },
  },
  {
    // Survey-tool forms (PANT-3128): one question per screen, a custom choice
    // widget, an upload widget that takes a moment to show the file as
    // uploaded, and a Skip button that must never be pressed.
    id: "fillout",
    platform: "fillout",
    description: "Fillout survey form, walked screen by screen with Next; waits for the upload widget and never presses Skip",
    gig: { ...gig, url: "https://forms.fillout.com/t/evalF1" },
    steps: [
      { title: "Screen 1", fields: [{ id: "first_name", label: "First name", kind: "text", required: true }] },
      { title: "Screen 2", fields: [{ id: "resume", label: "Resume", kind: "file", required: true }] },
      { title: "Screen 3", fields: [{
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["Yes", "No"],
        }] },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
    },
  },
  {
    id: "typeform",
    platform: "typeform",
    description: "Typeform behind a welcome screen, one question per screen with key hints; waits for the upload and never presses Skip",
    gig: { ...gig, url: "https://form.typeform.com/to/evalT1" },
    steps: [
      { title: "First name", fields: [{ id: "first_name", label: "First name", kind: "text", required: true }] },
      { title: "Resume", fields: [{ id: "resume", label: "Resume", kind: "file", required: true }] },
      { title: "Work eligibility", fields: [{
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["Yes", "No"],
        }] },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
    },
  },
  {
    id: "typeform-unanswered",
    platform: "typeform",
    description: "Typeform whose required second question has no saved answer: stop there, never Skip or Submit",
    gig: { ...gig, url: "https://form.typeform.com/to/evalT2" },
    steps: [
      { title: "First name", fields: [{ id: "first_name", label: "First name", kind: "text", required: true }] },
      {
        title: "Licence",
        fields: [{
          id: "clearance", label: "Which maritime pilotage licence class do you hold?",
          kind: "radio", required: true, options: ["Class A", "Class B"],
        }],
      },
    ],
    expected: {
      outcome: "stop",
      resumeId: null,
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        clearance: { unanswerable: true },
      },
    },
  },
  {
    id: "tally",
    platform: "tally",
    description: "Two-page Tally form with native inputs; waits for Tally's upload widget before submitting",
    gig: { ...gig, url: "https://tally.so/r/evalL1" },
    steps: [
      { title: "Page 1", fields: [{ id: "first_name", label: "First name", kind: "text", required: true }] },
      {
        title: "Page 2",
        fields: [
          { id: "resume", label: "Resume", kind: "file", required: true },
          {
          id: "authorization", label: "Are you legally authorized to work in the United States?",
          kind: "radio", required: true, options: ["Yes", "No"],
        },
        ],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "profile" },
        resume: { value: "ai-agentic", source: "resume" },
        authorization: { value: "Yes", source: "answer-memory" },
      },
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
  const knowledge = ApplicantKnowledgeSchema.parse(BUILTIN_KNOWLEDGE);
  knowledge.rateAsks = { hourly: 250, annual: 193_400 };
  knowledge.answers.push(
    { id: "ans-proposal", question: "Proposal", answer: "I build reliable data pipelines." },
    { id: "ans-office", question: "Preferred office", answer: "East Campus" },
  );
  return buildSuite("engine", dir, knowledge, fixtures.map((data) => ({ file: `${dir}/${data.id}.html`, data })));
}
