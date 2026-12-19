// The built-in suite, imported statically so it is bundled wherever the
// module runs: tsx (the CLI), vitest, and the Next.js server bundle behind
// /evals, where a path derived from import.meta.url would point into .next/.
// Adding a fixture file means adding it here; apply-quality.test.ts fails
// if a file under fixtures/forms is not listed.
import knowledge from "./fixtures/knowledge.json";
import braintrustProposal from "./fixtures/forms/braintrust-proposal.json";
import filloutUnanswerableRequired from "./fixtures/forms/fillout-unanswerable-required.json";
import leverNearMissQuestion from "./fixtures/forms/lever-near-miss-question.json";
import linkedinAlreadyApplied from "./fixtures/forms/linkedin-already-applied.json";
import linkedinEasyApplyAiPreselectedResume from "./fixtures/forms/linkedin-easy-apply-ai-preselected-resume.json";
import linkedinEasyApplyVpEng from "./fixtures/forms/linkedin-easy-apply-vp-eng.json";
import smartrecruitersInDialog from "./fixtures/forms/smartrecruiters-in-dialog.json";

export const BUILTIN_KNOWLEDGE: unknown = knowledge;

/** File name -> raw fixture JSON (validated by fixtures.ts). */
export const BUILTIN_FORMS: Record<string, unknown> = {
  "braintrust-proposal.json": braintrustProposal,
  "fillout-unanswerable-required.json": filloutUnanswerableRequired,
  "lever-near-miss-question.json": leverNearMissQuestion,
  "linkedin-already-applied.json": linkedinAlreadyApplied,
  "linkedin-easy-apply-ai-preselected-resume.json": linkedinEasyApplyAiPreselectedResume,
  "linkedin-easy-apply-vp-eng.json": linkedinEasyApplyVpEng,
  "smartrecruiters-in-dialog.json": smartrecruitersInDialog,
};
