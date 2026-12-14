// Public surface of the apply engine (PANT-1839). See docs/ARCHITECTURE.md,
// "Apply engine".
//
// The Playwright actuator and the fixture actuator are imported from their
// own files (./playwright-actuator.js, ./testing/fixture-actuator.js) so
// that importing the engine never pulls in a browser.
export type {
  AnswerSourceRef,
  ApplyResult,
  ApplyResultStatus,
  AtsDriver,
  ConsentRecord,
  FillAction,
  FormActuator,
  FormQuestion,
  FormQuestionKind,
  FormSnapshot,
  FormState,
  HumanVerificationKind,
  ResolvedAnswer,
} from "./types.js";
export { getAtsDriver, listAtsDrivers, registerAtsDriver, resolveAtsDriver } from "./registry.js";
export {
  isLegalCommitment,
  matchSavedAnswer,
  normalizeText,
  resolveAnswers,
  type AnswerResolution,
  type ApplyKnowledge,
  type KnownFile,
  type RecalledAnswer,
} from "./answers.js";
export { runApplyItem, type ApplyDeps, type ApplyItem, type SubmitDecision } from "./run.js";
export {
  auditPreSubmit,
  hasBotOrAiLeak,
  type ExpectedWorkAuth,
  type PreSubmitAuditCode,
  type PreSubmitAuditInput,
  type PreSubmitAuditIssue,
  type PreSubmitAuditResult,
  type PreSubmitAuditSeverity,
} from "./pre-submit-audit.js";
export { greenhouseDriver } from "./drivers/greenhouse.js";
export { registerBuiltinAtsDrivers } from "./register-builtin.js";
export { smartRecruitersDriver } from "./drivers/smartrecruiters.js";
