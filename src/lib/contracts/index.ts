// Public API for contract compilation, PDF rendering, and drift detection (PANT-2594).
export {
  BRACKET_TYPES,
  ContractCompilationError,
  compileContractMarkdown,
  compileContractMarkdownOrThrow,
  extractTemplateBrackets,
} from "./bracket-compiler.js";
export type {
  BracketCompilationErrorDetail,
  BracketDescriptor,
  BracketType,
  CompileContractOptions,
  CompileContractResult,
} from "./bracket-compiler.js";
export {
  computeContractHash,
  renderContractHtml,
  renderContractPdf,
} from "./pdf-renderer.js";
export type {
  RenderContractOptions,
  RenderedContract,
  SignatureParty,
} from "./pdf-renderer.js";
export {
  detectAllEngagementsDrift,
  detectEngagementDrift,
  evaluateEngagementDrift,
} from "./drift-detector.js";
export type {
  DetectDriftOptions,
  DriftCode,
  DriftFinding,
  DriftSeverity,
  EngagementDriftReport,
} from "./drift-detector.js";
