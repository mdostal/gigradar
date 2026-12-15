// Contract <-> Invoice & Retainer Drift Detector (PANT-2594).
//
// Detects operational and billing mismatches for an engagement:
//   - missing_continuation_addendum: month_to_month engagement (or expired
//     signed contract) without a signed retainer_continuation addendum.
//   - paid_rate_mismatch: invoice amount != expected contract/engagement rate
//     (accounting for signed change orders if linked or active).
//   - retainer_cap_warning_75 / retainer_cap_critical_95 / retainer_cap_exceeded:
//     retainer burn thresholds against monthly_hours_cap.
//   - overdue_invoice: unpaid invoice past due_at (critical when > 7 days overdue).
//   - overdue_obligation: pending/in_progress/overdue contract obligation past due_date.
import type { DbOption } from "../store/gigs.js";
import {
  getEngagement,
  getRetainerBurn,
  listContractObligations,
  listContracts,
  listEngagements,
  listInvoices,
  setInvoiceDriftFlags,
  type StoredContract,
  type StoredContractObligation,
  type StoredDriftFlag,
  type StoredEngagement,
  type StoredInvoice,
} from "../store/engagements.js";

export type DriftCode =
  | "missing_continuation_addendum"
  | "paid_rate_mismatch"
  | "retainer_cap_warning_75"
  | "retainer_cap_critical_95"
  | "retainer_cap_exceeded"
  | "overdue_invoice"
  | "overdue_obligation";

export type DriftSeverity = "info" | "warning" | "critical";

export interface DriftFinding {
  code: DriftCode;
  severity: DriftSeverity;
  message: string;
  engagementId: string;
  entityType: "engagement" | "contract" | "invoice" | "obligation" | "retainer";
  entityId: string;
  details?: Record<string, unknown>;
}

export interface DetectDriftOptions extends DbOption {
  /** YYYY-MM period to evaluate retainer burn for (defaults to current UTC YYYY-MM). */
  periodYm?: string;
  /** ISO date (YYYY-MM-DD) used for overdue comparisons (defaults to current UTC date). */
  asOfDate?: string;
  /** When true, persists invoice-scoped drift flags back onto `invoices.drift_flags`. */
  persistInvoiceFlags?: boolean;
}

export interface EngagementDriftReport {
  engagementId: string;
  periodYm: string;
  asOfDate: string;
  findings: DriftFinding[];
}

function defaultAsOfDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(earlierIsoDate: string, laterIsoDate: string): number {
  const a = Date.parse(`${earlierIsoDate.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${laterIsoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

function resolveExpectedMonthlyFeeCents(
  engagement: StoredEngagement,
  contracts: StoredContract[],
  invoice: StoredInvoice,
): number {
  if (invoice.contractId) {
    const linked = contracts.find((c) => c.id === invoice.contractId);
    if (linked && linked.monthlyFeeCents !== null) {
      return linked.monthlyFeeCents;
    }
  }

  // Prefer most recent signed continuation/sow/msa that specifies a monthly fee.
  const signedWithFee = contracts.find(
    (c) =>
      c.status === "signed" &&
      c.kind !== "change_order" &&
      c.monthlyFeeCents !== null,
  );
  if (signedWithFee && signedWithFee.monthlyFeeCents !== null) {
    return signedWithFee.monthlyFeeCents;
  }

  return engagement.monthlyFeeCents;
}

/**
 * Pure drift evaluator over pre-fetched engagement entities.
 */
export function evaluateEngagementDrift(params: {
  engagement: StoredEngagement;
  contracts: StoredContract[];
  obligations: StoredContractObligation[];
  invoices: StoredInvoice[];
  retainerBurn: {
    includedHours: number;
    monthlyHoursCap: number | null;
    percentUsed: number | null;
    warningLevel: "none" | "warning_75" | "critical_95" | "over_cap";
  };
  periodYm: string;
  asOfDate: string;
}): DriftFinding[] {
  const { engagement, contracts, obligations, invoices, retainerBurn, periodYm, asOfDate } = params;
  const findings: DriftFinding[] = [];

  // 1. Missing continuation addendum
  const signedContinuation = contracts.find(
    (c) => c.kind === "retainer_continuation" && c.status === "signed",
  );
  const expiredSignedPrimary = contracts.find(
    (c) =>
      c.status === "signed" &&
      (c.kind === "msa" || c.kind === "sow") &&
      c.expiresAt !== null &&
      c.expiresAt.slice(0, 10) < asOfDate,
  );

  if (
    (engagement.status === "month_to_month" || (engagement.status === "active" && Boolean(expiredSignedPrimary))) &&
    !signedContinuation
  ) {
    findings.push({
      code: "missing_continuation_addendum",
      severity: "warning",
      message:
        engagement.status === "month_to_month"
          ? `Engagement "${engagement.clientName}" is billing month-to-month without a signed retainer continuation addendum.`
          : `Engagement "${engagement.clientName}" has an expired signed contract (${expiredSignedPrimary!.expiresAt}) without a signed retainer continuation addendum.`,
      engagementId: engagement.id,
      entityType: "engagement",
      entityId: engagement.id,
      details: {
        engagementStatus: engagement.status,
        expiredContractId: expiredSignedPrimary?.id ?? null,
      },
    });
  }

  // 2. Retainer hour-cap guardrails (75% / 95% / >100%)
  if (retainerBurn.monthlyHoursCap !== null && retainerBurn.monthlyHoursCap > 0) {
    if (retainerBurn.warningLevel === "over_cap") {
      findings.push({
        code: "retainer_cap_exceeded",
        severity: "critical",
        message: `Retainer cap exceeded for ${periodYm}: ${retainerBurn.includedHours}h used of ${retainerBurn.monthlyHoursCap}h cap (${retainerBurn.percentUsed}%).`,
        engagementId: engagement.id,
        entityType: "retainer",
        entityId: `${engagement.id}:${periodYm}`,
        details: { ...retainerBurn, periodYm },
      });
    } else if (retainerBurn.warningLevel === "critical_95") {
      findings.push({
        code: "retainer_cap_critical_95",
        severity: "critical",
        message: `Retainer burn at ${retainerBurn.percentUsed}% (${retainerBurn.includedHours}h / ${retainerBurn.monthlyHoursCap}h) for ${periodYm}; stage change order or overage approval.`,
        engagementId: engagement.id,
        entityType: "retainer",
        entityId: `${engagement.id}:${periodYm}`,
        details: { ...retainerBurn, periodYm },
      });
    } else if (retainerBurn.warningLevel === "warning_75") {
      findings.push({
        code: "retainer_cap_warning_75",
        severity: "warning",
        message: `Retainer burn reached ${retainerBurn.percentUsed}% (${retainerBurn.includedHours}h / ${retainerBurn.monthlyHoursCap}h) for ${periodYm}.`,
        engagementId: engagement.id,
        entityType: "retainer",
        entityId: `${engagement.id}:${periodYm}`,
        details: { ...retainerBurn, periodYm },
      });
    }
  }

  // 3. Invoice rate mismatch & overdue invoices
  for (const inv of invoices) {
    if (inv.status === "void") continue;

    const expectedCents = resolveExpectedMonthlyFeeCents(engagement, contracts, inv);
    if (expectedCents > 0 && inv.amountCents !== expectedCents) {
      findings.push({
        code: "paid_rate_mismatch",
        severity: inv.status === "paid" ? "critical" : "warning",
        message: `Invoice ${inv.invoiceNumber} (${inv.periodYm}) amount ${inv.amountCents}c does not match expected contract rate ${expectedCents}c.`,
        engagementId: engagement.id,
        entityType: "invoice",
        entityId: inv.id,
        details: {
          invoiceNumber: inv.invoiceNumber,
          invoiceStatus: inv.status,
          actualCents: inv.amountCents,
          expectedCents,
        },
      });
    }

    if (
      (inv.status === "sent" || inv.status === "viewed" || inv.status === "overdue") &&
      inv.dueAt &&
      inv.dueAt.slice(0, 10) < asOfDate
    ) {
      const daysOverdue = daysBetween(inv.dueAt, asOfDate);
      findings.push({
        code: "overdue_invoice",
        severity: daysOverdue > 7 ? "critical" : "warning",
        message: `Invoice ${inv.invoiceNumber} (${inv.periodYm}) is ${daysOverdue} day(s) overdue (due ${inv.dueAt.slice(0, 10)}).`,
        engagementId: engagement.id,
        entityType: "invoice",
        entityId: inv.id,
        details: {
          invoiceNumber: inv.invoiceNumber,
          dueAt: inv.dueAt,
          daysOverdue,
        },
      });
    }
  }

  // 4. Overdue contract obligations (e.g. portfolio exchange deadlines)
  for (const obl of obligations) {
    if (obl.status === "completed" || obl.status === "waived") continue;
    if (obl.dueDate && obl.dueDate.slice(0, 10) < asOfDate) {
      const daysOverdue = daysBetween(obl.dueDate, asOfDate);
      findings.push({
        code: "overdue_obligation",
        severity: "warning",
        message: `Contract obligation (${obl.kind}) is ${daysOverdue} day(s) past due date ${obl.dueDate.slice(0, 10)}.`,
        engagementId: engagement.id,
        entityType: "obligation",
        entityId: obl.id,
        details: {
          contractId: obl.contractId,
          kind: obl.kind,
          dueDate: obl.dueDate,
          daysOverdue,
        },
      });
    }
  }

  return findings;
}

/** Runs drift detection for a single engagement against the SQLite store. */
export function detectEngagementDrift(
  engagementId: string,
  opts: DetectDriftOptions = {},
): EngagementDriftReport | null {
  const engagement = getEngagement(engagementId, opts);
  if (!engagement) return null;

  const asOfDate = opts.asOfDate ?? defaultAsOfDate();
  const periodYm = opts.periodYm ?? asOfDate.slice(0, 7);

  const contracts = listContracts({ engagementId }, opts);
  const obligations = listContractObligations({ engagementId }, opts);
  const invoices = listInvoices({ engagementId }, opts);
  const retainerBurn = getRetainerBurn(engagementId, periodYm, opts);

  const findings = evaluateEngagementDrift({
    engagement,
    contracts,
    obligations,
    invoices,
    retainerBurn,
    periodYm,
    asOfDate,
  });

  if (opts.persistInvoiceFlags) {
    for (const inv of invoices) {
      const flagsForInvoice: StoredDriftFlag[] = findings
        .filter((f) => f.entityType === "invoice" && f.entityId === inv.id)
        .map((f) => ({ code: f.code, severity: f.severity, message: f.message }));
      setInvoiceDriftFlags(inv.id, flagsForInvoice, opts);
    }
  }

  return {
    engagementId,
    periodYm,
    asOfDate,
    findings,
  };
}

/** Runs drift detection across all active and month-to-month engagements. */
export function detectAllEngagementsDrift(opts: DetectDriftOptions = {}): EngagementDriftReport[] {
  const engagements = listEngagements({ status: ["active", "month_to_month"] }, opts);
  const reports: EngagementDriftReport[] = [];
  for (const eng of engagements) {
    const report = detectEngagementDrift(eng.id, opts);
    if (report) reports.push(report);
  }
  return reports;
}
