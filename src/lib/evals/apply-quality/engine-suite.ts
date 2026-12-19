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
    // Survey-tool forms (PANT-3128). Each page is built from the screens
    // captured from the tool's own public template (see the file header):
    // walked with the form's own Next, an upload widget that shows the file
    // as uploading before uploaded, and the form's own Submit.
    id: "fillout",
    platform: "fillout",
    description: "Fillout's resume template: Start, one question per screen, FilePond upload, then two references that are not the applicant",
    gig: { ...gig, url: "https://forms.fillout.com/t/2u9JgnGM8Hus" },
    steps: [
      { title: "Name", fields: [{ id: "full_name", label: "What's your Full Name?", kind: "text", required: false }] },
      { title: "Resume", fields: [{ id: "resume", label: "For us to get to know you better, please upload your resume here:", kind: "file", required: false }] },
      {
        title: "References",
        fields: [
          { id: "reference_1_name", label: "Full Name", kind: "text", required: false },
          { id: "reference_1_email", label: "Email", kind: "email", required: false },
          { id: "reference_2_name", label: "Full Name", kind: "text", required: false },
        ],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        full_name: { value: "Jordan Sample", source: "answer-memory" },
        resume: { value: "ai-agentic", source: "resume" },
        reference_1_name: { unanswerable: true },
        reference_1_email: { unanswerable: true },
        reference_2_name: { unanswerable: true },
      },
    },
  },
  {
    id: "typeform",
    platform: "typeform",
    description: "Typeform's CV template: welcome screen, one question per screen, upload widget, an optional consent left alone",
    gig: { ...gig, url: "https://form.typeform.com/to/VhUMZzeY" },
    steps: [
      { title: "First name", fields: [{ id: "first_name", label: "First things first, what's your first name?", kind: "text", required: false }] },
      { title: "Resume", fields: [{ id: "resume", label: "Time to upload your resume, Jordan Sample.", kind: "file", required: false }] },
      {
        title: "Email",
        fields: [{ id: "email", label: "Thanks! We'll send you a confirmation and follow-up. What email address should we use?", kind: "email", required: false }],
      },
      {
        title: "Storing",
        fields: [{
          id: "storing", label: "Would you be okay with us storing your resume to see if there's a match with future vacancies?",
          kind: "radio", required: false, options: ["I accept", "I don’t accept"],
        }],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        first_name: { value: "Jordan", source: "answer-memory" },
        resume: { value: "ai-agentic", source: "resume" },
        email: { value: "jordan.sample@example.com", source: "answer-memory" },
        storing: { unanswerable: true },
      },
    },
  },
  {
    id: "typeform-unanswered",
    platform: "typeform",
    description: "Typeform's newsletter form, whose one required question has no saved answer: stop there, never press OK",
    gig: { ...gig, url: "https://form.typeform.com/to/f9ErlyGj" },
    steps: [{
      title: "Newsletter",
      fields: [{
        id: "newsletter_email",
        label: "Sign up for our newsletter to receive exclusive updates, invitations, and expert tips from our team.",
        kind: "email", required: true,
      }],
    }],
    expected: {
      outcome: "stop",
      resumeId: null,
      answers: { newsletter_email: { unanswerable: true } },
    },
  },
  {
    id: "tally",
    platform: "tally",
    description: "Tally's freelance-quote template: four pages with native inputs and radios, Tally's upload widget, Submit on the last page",
    gig: { ...gig, url: "https://tally.so/r/mZyO0n" },
    steps: [
      { title: "Page 1", fields: [{ id: "name", label: "Hi! What's your name?", kind: "text", required: true }] },
      {
        title: "Page 2",
        fields: [{
          id: "service", label: "What can I help you with Jordan Sample?",
          kind: "radio", required: true, options: ["Graphic design", "Web design", "Web development"],
        }],
      },
      {
        title: "Page 3",
        fields: [
          { id: "resume", label: "Or any documents you'd like to share, such as your resume?", kind: "file", required: false },
          { id: "website", label: "Is there a website I can visit?", kind: "url", required: false },
        ],
      },
      {
        title: "Page 4",
        fields: [
          { id: "contact", label: "How can I contact you?", kind: "email", required: true },
          { id: "phone", label: "Phone", kind: "tel", required: false },
        ],
      },
    ],
    expected: {
      outcome: "submit",
      resumeId: "ai-agentic",
      answers: {
        name: { value: "Jordan Sample", source: "answer-memory" },
        service: { value: "Web development", source: "answer-memory" },
        resume: { value: "ai-agentic", source: "resume" },
        website: { unanswerable: true },
        contact: { value: "jordan.sample@example.com", source: "answer-memory" },
        phone: { value: "5550100123", source: "profile" },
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
    // The survey-tool templates' own questions (PANT-3128).
    { id: "ans-survey-full-name", question: "What's your Full Name?", answer: "Jordan Sample" },
    { id: "ans-survey-first-name", question: "First things first, what's your first name?", answer: "Jordan" },
    { id: "ans-survey-email", question: "Thanks! We'll send you a confirmation and follow-up. What email address should we use?", answer: "jordan.sample@example.com" },
    { id: "ans-survey-name", question: "Hi! What's your name?", answer: "Jordan Sample" },
    { id: "ans-survey-service", question: "What can I help you with Jordan Sample?", answer: "Web development" },
    { id: "ans-survey-contact", question: "How can I contact you?", answer: "jordan.sample@example.com" },
  );
  return buildSuite("engine", dir, knowledge, fixtures.map((data) => ({ file: `${dir}/${data.id}.html`, data })));
}
