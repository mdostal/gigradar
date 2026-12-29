// Public API of the SQLite-backed Gig store. This is the only import path
// anything outside src/lib/store should use — see docs/ARCHITECTURE.md.
export { DEFAULT_BUSY_TIMEOUT_MS, closeDb, getDb, withTransaction } from "./db.js";
export { getDefaultDataDir, getDefaultDbPath } from "./path.js";
export { addToMatch, ensureGig, getCompAnomaly, getGig, getLastSeenMax, gigKey, isOutsideMatch, listAwaitingPageRead, listGigs, listGroupScores, listStoredReadings, recordScan, resolveGigKey, setCompAnomaly, setOutcome, setPriorityLevel, recomputePriorityLevels, setRankBucket, setStatus, setTier, scoreUnscoredGig, updateGigPosting, withPosting, getPostingDetails, withStoredPostingDetails } from "./gigs.js";
export type { DbOption, GigPosting, RecordScanOptions } from "./gigs.js";
export { ARCHIVE_AFTER_DAYS, RETIER_AFTER_DAYS, backfillCompAnomalies, runStaleGigMaintenance } from "./maintenance.js";
export type { StaleGigMaintenanceResult } from "./maintenance.js";
export {
  getDraft,
  listAutoFireDecisions,
  listDrafts,
  markDraftFailed,
  markDraftSubmitted,
  markDraftSubmitting,
  recordAutoFireDecision,
  saveDraft,
  setDraftStatus,
  stampDraftSosia,
} from "./drafts.js";
export { getInterviewPrep, listInterviewPrep, saveInterviewPrep } from "./prep.js";
export { listSosiaAsks, listSosiaDifferences, recordSosiaComparison, recordSosiaDifferences } from "./sosia-differences.js";
export type { StoredSosiaAsk, StoredSosiaDifference } from "./sosia-differences.js";
export { getLastScanCycle, recordScanCycle } from "./scan-cycles.js";
export { linkSourceRunsToCycle, listSourceRuns, recordSourceRun } from "./source-runs.js";
export type { SourceRunErrorClass, SourceRunInput, SourceRunOutcome, StoredSourceRun } from "./source-runs.js";
export {
  completeAdapterRun,
  createAdapterRun,
  failAdapterRun,
  getAdapterRun,
  getAdapterRunResult,
  getLatestAdapterRun,
  listAdapterRunResults,
} from "./adapter-runs.js";
export type { CompleteAdapterRunInput } from "./adapter-runs.js";
export type { RecordScanCycleInput } from "./scan-cycles.js";
export { listApplyEvalRuns, recordApplyEvalRun } from "./apply-evals.js";
export type { StoredApplyEvalRun } from "./apply-evals.js";
export { listResumeReviewSuggestions, saveResumeReviewSuggestion } from "./resume-reviews.js";
export type { ResumeReviewSuggestion } from "./resume-reviews.js";
export {
  deleteChatSessionHistory,
  listChatPreferences,
  loadChatSessionHistory,
  recordChatPreference,
  saveChatSessionHistory,
} from "./chat.js";
export { deleteApplicantAnswer, listApplicantAnswers, saveApplicantAnswer } from "./answers.js";
// People and company memory (#301). Its tables are created by the module itself, on first use.
export {
  COMPANY_KINDS,
  INTERACTION_KINDS,
  INTERACTION_OUTCOMES,
  companiesForApplication,
  companyMemoryKey,
  companyRollup,
  deleteInteraction,
  deletePerson,
  ensurePeopleSchema,
  findPersonByHandle,
  getCompany,
  getRelationshipContext,
  getInteraction,
  getPerson,
  gigKeysForCompany,
  linkCompanyToApplication,
  listCompanies,
  listCompanyRollups,
  listInteractions,
  linkedinProfileHandle,
  listPeople,
  recordInteraction,
  recordNetworkConnection,
  setRelationshipContext,
  upsertCompany,
  upsertPerson,
  WARMTH_TIERS,
} from "./people.js";
export type {
  CompanyKind,
  CompanyOutcome,
  CompanyRollup,
  ConnectionDegree,
  InteractionFilter,
  InteractionKind,
  InteractionOutcome,
  PeopleFilter,
  PersonApplicationLink,
  PersonHandle,
  NetworkConnectionInput,
  RecordInteractionInput,
  RelationshipContext,
  RelationshipContextInput,
  StoredCompany,
  StoredInteraction,
  StoredPerson,
  UpsertCompanyInput,
  UpsertPersonInput,
  WarmthTier,
} from "./people.js";
export {
  approveWarmOutreach,
  getWarmLead,
  hasRelationshipContext,
  listWarmLeads,
  recordWarmLeadOutcome,
  recordWarmOutreachSent,
  updateWarmLeadPlan,
  upsertWarmLead,
  WARM_LEAD_FOLLOW_UP_DAYS,
  WARM_LEAD_OUTCOMES,
  WARM_LEAD_STATUSES,
  WARM_OUTREACH_APPROACHES,
} from "./warm-leads.js";
export type {
  WarmLead,
  WarmLeadFilter,
  WarmLeadInput,
  WarmLeadOutcome,
  WarmLeadPlanInput,
  WarmLeadStatus,
  WarmOutreachApproach,
  WarmOutreachApproval,
  WarmOutreachSent,
} from "./warm-leads.js";
export type { GetDbOptions } from "./db.js";
export type {
  AdapterRunStatus,
  ApplyAnswerUsed,
  ApplyAttemptStatus,
  ApplyQueueLastStatus,
  ApplyQueueState,
  ConsentDecision,
  DraftFilter,
  DraftStatus,
  GigFilter,
  GigStatus,
  NeedsAnswerScope,
  NeedsAnswerStatus,
  OutcomeReason,
  ScanSummary,
  SourceScanBatch,
  StoredAdapterRun,
  StoredAdapterRunResult,
  StoredApplicantAnswer,
  StoredApplyAttempt,
  StoredApplyQueueItem,
  StoredAutoFireDecision,
  StoredChatPreference,
  StoredConsent,
  StoredDraft,
  StoredGig,
  StoredInterviewPrep,
  StoredNeedsAnswer,
  StoredScanCycle,
} from "./types.js";

export {
  HISTORY_MATCH_WINDOW_DAYS,
  countRecentApplications,
  enrichApplication,
  findRecordedApplication,
  importApplications,
  listApplicationLedger,
  listApplications,
  gigsWithRecordedApplication,
  listStageHistory,
  reconcileApplicationLedger,
  recordApplication,
  recordApplicationEvent,
  setApplicationStage,
  setApplicationThread,
} from "./applications.js";
export type {
  ApplicationEnrichment,
  ApplicationLedgerEntry,
  ImportedApplication,
  ImportedApplicationResult,
  LedgerReconcileResult,
  LedgerRowReport,
  RecordedApplicationMatch,
  StageHistoryEntry,
} from "./applications.js";
// Estimated, unconfirmed application volume (#442), kept apart from `applications`.
export {
  deleteApplicationCohort,
  getApplicationCohort,
  listApplicationCohorts,
  upsertApplicationCohort,
  validateApplicationCohort,
} from "./application-cohorts.js";
export type { ApplicationCohort, ApplicationCohortInput } from "./application-cohorts.js";
export { APPLICATION_STAGES, STAGE_SOURCES, gigStatusForStage, isApplicationStage, outcomeForStage } from "./application-stages.js";
export type { ApplicationStage, StageChange, StageChangeMeta, StageSource } from "./application-stages.js";

// Interview rounds (#298): rounds, people, questions and per-round prep of
// one application. Stage and answer-memory rules: src/lib/apply/interview-rounds.ts.
export {
  ROUND_OUTCOMES,
  ROUND_SOURCES,
  ROUND_TYPES,
  deleteInterviewRound,
  findInterviewRoundByUid,
  getInterviewRound,
  insertInterviewRound,
  listInterviewRounds,
  saveRoundPrep,
  saveRoundQuestion,
  updateInterviewRound,
} from "./interview-rounds.js";
export type { RoundFields, RoundOutcome, RoundPerson, RoundQuestion, RoundSource, RoundType, StoredInterviewRound } from "./interview-rounds.js";

// Apply queue, result log, needs-answer inbox and consent log (PANT-1863,
// PANT-1868, PANT-1838, PANT-1865). Policy on top of these (rate limits,
// the daily cap) is src/lib/apply/queue.ts.
export { APPLY_ATTEMPT_STATUSES, APPLY_QUEUE_STATES } from "./types.js";
export {
  DEFAULT_APPLY_LEASE_MS,
  DEFAULT_MAX_APPLY_ATTEMPTS,
  FAILED_RETRY_BACKOFF_MS,
  claimNextApplyItem,
  peekOrderedApplyItems,
  peekNextApplyItem,
  compareApplyRankKeys,
  claimApplyItemForReport,
  clearPlatformHold,
  DUPLICATE_PENDING_STALE_MS,
  markApplyItemNeedsCheck,
  markApplyItemSent,
  reconcileSubmittedApplyItems,
  reconcileRecordedApplications,
  closeApplyItemsForRecordedSubmission,
  releaseStaleDuplicatePending,
  completeApplyItem,
  deferPlatform,
  enqueueApplication,
  extendApplyLease,
  getApplyItem,
  getPlatformHold,
  listApplyQueue,
  listApplyPlatformSignals,
  queueStateForStatus,
  recoverStaleApplyItems,
  requeueAnswered,
  requeueApplyItem,
  requeueParked,
  setPlatformHold,
} from "./apply-queue.js";
export type {
  ApplyQueueFilter,
  ClaimApplyItemInput,
  CompleteApplyItemInput,
  CompleteApplyItemOutcome,
  EnqueueApplicationInput,
} from "./apply-queue.js";
export {
  applyTally,
  countAttemptsSince,
  finishApplyAttempt,
  getApplyAttempt,
  listApplyAttempts,
  markInterruptedAttempts,
  platformSubmissionTimes,
  startApplyAttempt,
  submissionsOnDay,
} from "./apply-attempts.js";
export type { ApplyAttemptFilter, ApplyTallyRow, FinishApplyAttemptInput, StartApplyAttemptInput } from "./apply-attempts.js";
export { dismissNeedsAnswer, listNeedsAnswer, needsAnswerKey, raiseNeedsAnswer, resolveNeedsAnswer } from "./needs-answer.js";
export type { NeedsAnswerKeyOptions, RaiseNeedsAnswerInput } from "./needs-answer.js";
export { HOLD_LIMIT_TYPES, holdEventDedupeKey, listHoldEvents, recordHoldEvent } from "./apply-hold-events.js";
export type { HoldEventInput, HoldLimitType, StoredHoldEvent } from "./apply-hold-events.js";
export { foldText, keyTokens } from "./text-key.js";
export { listConsents, logConsent } from "./consent-log.js";
export type { ConsentFilter, LogConsentInput } from "./consent-log.js";
export { listProcessInstances, pruneProcessInstances, removeProcessInstance, writeProcessInstance } from "./process-runtime.js";
export type { ProcessInstance, ProcessLaunchMode, ProcessRole } from "./process-runtime.js";
export {
  BILLABLE_MODES,
  BILLING_CADENCES,
  CONTRACT_KINDS,
  CONTRACT_STATUSES,
  ENGAGEMENT_SCHEMA_STATEMENTS,
  ENGAGEMENT_STATUSES,
  INVOICE_PROVIDERS,
  INVOICE_STATUSES,
  OBLIGATION_KINDS,
  OBLIGATION_STATUSES,
  TIME_ENTRY_CATEGORIES,
  createContract,
  createContractObligation,
  deleteEngagement,
  ensureEngagementSchema,
  getContract,
  getContractObligation,
  getEngagement,
  getInvoice,
  getRetainerBurn,
  listContractObligations,
  listContracts,
  listEngagements,
  listInvoices,
  listTimeEntries,
  logTimeEntry,
  setInvoiceDriftFlags,
  updateContract,
  updateContractObligation,
  updateEngagementStatus,
  upsertEngagement,
  upsertInvoice,
} from "./engagements.js";
export type {
  BillableMode,
  BillingCadence,
  ContractFilter,
  ContractInput,
  ContractKind,
  ContractObligationInput,
  ContractPatch,
  ContractStatus,
  EngagementFilter,
  EngagementInput,
  EngagementStatus,
  InvoiceInput,
  InvoiceProvider,
  InvoiceStatus,
  ObligationKind,
  ObligationStatus,
  RetainerBurnSummary,
  RetainerWarningLevel,
  StoredContract,
  StoredContractObligation,
  StoredDriftFlag,
  StoredEngagement,
  StoredInvoice,
  StoredTimeEntry,
  TimeEntryCategory,
  TimeEntryInput,
} from "./engagements.js";
export {
  ENTITY_KINDS,
  SCAM_CATEGORIES,
  SCAM_SOURCE_CHANNELS,
  GHOSTING_DEFINITION,
  PULL_DEFINITION,
  anonymizeReport,
  classifyEntityKind,
  ensureMarketForensicsSchema,
  getMarketForensicsReport,
  isNoiseCompany,
  isPlaceholderTitle,
  listRepostChains,
  listScamIncidents,
  rebuildRepostChains,
  recordScamIncident,
  repostChainKey,
  toMarkdownReport,
} from "./market-forensics.js";
export type {
  AgeBands,
  EntityKind,
  ForensicsKpis,
  ForensicsOptions,
  GhostingReport,
  MarketForensicsReport,
  OutcomeBreakdown,
  PlatformFunnelPair,
  PlatformHarvesterEntry,
  PlatformHarvesterFunnels,
  PullReconciliation,
  RebuildRepostChainsResult,
  RecordScamIncidentInput,
  RepostChainFilter,
  ScamCategory,
  ScamCategoryCount,
  ScamIncidentFilter,
  ScamSourceChannel,
  ScamTaxonomy,
  StoredRepostChain,
  StoredRepostChainMember,
  StoredScamIncident,
  TopReposterRow,
} from "./market-forensics.js";

