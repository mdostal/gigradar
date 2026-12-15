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
export {
  DocuSealESignProvider,
  ManualESignProvider,
  archiveSignedPdf,
  defaultContractsArchiveDir,
  recordManualSignedPdf,
  sendContractForSignature,
  syncContractSignatureStatus,
} from "./esign.js";
export type {
  DocuSealOptions,
  ESignEnvelope,
  ESignEnvelopeState,
  ESignEnvelopeStatus,
  ESignProvider,
  ESignSigner,
  FetchLike,
  SendContractOptions,
  SendContractResult,
  SendForSignatureRequest,
  SyncSignatureOptions,
  SyncSignatureResult,
  UploadSignedPdfOptions,
} from "./esign.js";
export {
  ManualBillingProvider,
  StripeBillingProvider,
  draftMonthlyInvoiceForEngagement,
  syncEngagementInvoices,
} from "./invoice-sync.js";
export type {
  BillingProvider,
  CreateDraftInvoiceRequest,
  DraftMonthlyInvoiceOptions,
  DraftMonthlyInvoiceResult,
  InvoiceLineItem,
  RemoteInvoice,
  StripeBillingOptions,
  SyncInvoicesOptions,
  SyncInvoicesResult,
} from "./invoice-sync.js";
export {
  GitHubRepoLegalDocSource,
  GmailThreadLegalDocSource,
  GoogleDriveLegalDocSource,
  LocalRepoLegalDocSource,
  classifyLegalDocument,
  indexLegalDocuments,
  isLegalDocumentFilename,
} from "./legal-doc-indexer.js";
export type {
  GitHubRepoSourceOptions,
  GmailThreadSourceOptions,
  GoogleDriveSourceOptions,
  IndexLegalDocumentsOptions,
  IndexLegalDocumentsResult,
  IndexedLegalDocument,
  LegalDocCategory,
  LegalDocSource,
  LegalDocSourceKind,
  LocalRepoSourceOptions,
} from "./legal-doc-indexer.js";
