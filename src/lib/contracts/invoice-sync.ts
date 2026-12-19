// Billing / invoice sync adapter (Stripe + manual ledger) with human-gated
// monthly invoice drafting on billing_day and drift-flag reconciliation (PANT-2595).
//
// Human-gate rule: draftMonthlyInvoiceForEngagement() NEVER auto-sends an
// invoice — it always creates a `draft` invoice for operator review/approval.
// Secret boundary: Stripe API keys are never logged, returned, or included in errors.
import type { DbOption } from "../store/gigs.js";
import {
  getEngagement,
  listContracts,
  listInvoices,
  setInvoiceDriftFlags,
  upsertInvoice,
  type InvoiceProvider,
  type InvoiceStatus,
  type StoredContract,
  type StoredInvoice,
} from "../store/engagements.js";
import { detectEngagementDrift, type DriftFinding } from "./drift-detector.js";
import type { FetchLike } from "./esign.js";

export interface RemoteInvoice {
  externalId: string;
  invoiceNumber: string;
  periodYm: string;
  amountCents: number;
  status: InvoiceStatus;
  provider: InvoiceProvider;
  paymentUrl?: string | null;
  issuedAt?: string | null;
  dueAt?: string | null;
  paidAt?: string | null;
}

export interface CreateDraftInvoiceRequest {
  engagementId: string;
  clientName: string;
  customerId?: string;
  invoiceNumber: string;
  periodYm: string;
  amountCents: number;
  description: string;
}

export interface BillingProvider {
  readonly name: InvoiceProvider;
  listRemoteInvoices(opts?: { customerId?: string; periodYm?: string; sinceIso?: string }): Promise<RemoteInvoice[]>;
  createDraftInvoice?(req: CreateDraftInvoiceRequest): Promise<RemoteInvoice>;
}

export interface StripeBillingOptions {
  /** Stripe secret API key (resolved from env/Portunus, never logged). */
  apiKey: string;
  /** Optional base URL override (defaults to https://api.stripe.com). */
  baseUrl?: string;
  /** Optional custom fetch implementation for testing. */
  fetch?: FetchLike;
}

function unixToIso(ts: unknown): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  return new Date(ts * 1000).toISOString();
}

function isoToPeriodYm(iso: string | null | undefined, fallback: string): string {
  if (!iso || iso.length < 7) return fallback;
  const candidate = iso.slice(0, 7);
  return /^\d{4}-\d{2}$/.test(candidate) ? candidate : fallback;
}

function mapStripeStatus(rawStatus: unknown, dueAtIso: string | null, nowIso: string): InvoiceStatus {
  const s = typeof rawStatus === "string" ? rawStatus.toLowerCase().trim() : "";
  if (s === "paid") return "paid";
  if (s === "void" || s === "uncollectible") return "void";
  if (s === "draft") return "draft";
  if (s === "open") {
    if (dueAtIso && dueAtIso < nowIso) return "overdue";
    return "sent";
  }
  return "draft";
}

/**
 * Stripe Invoices API adapter (read + human-gated draft creation).
 */
export class StripeBillingProvider implements BillingProvider {
  readonly name: InvoiceProvider = "stripe";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: StripeBillingOptions) {
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new Error("Stripe apiKey is required");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.stripe.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
  }

  async listRemoteInvoices(opts: { customerId?: string; periodYm?: string; sinceIso?: string } = {}): Promise<RemoteInvoice[]> {
    const params = new URLSearchParams({ limit: "100" });
    if (opts.customerId) params.set("customer", opts.customerId);
    if (opts.sinceIso) {
      const epoch = Math.floor(Date.parse(opts.sinceIso) / 1000);
      if (Number.isFinite(epoch) && epoch > 0) {
        params.set("created[gte]", String(epoch));
      }
    }

    const res = await this.fetchImpl(`${this.baseUrl}/v1/invoices?${params.toString()}`, {
      method: "GET",
      headers: this.authHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Stripe listRemoteInvoices failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { data?: Array<Record<string, unknown>> };
    const nowIso = new Date().toISOString();
    const fallbackYm = opts.periodYm ?? nowIso.slice(0, 7);
    const items = Array.isArray(body.data) ? body.data : [];

    const mapped: RemoteInvoice[] = items.map((inv) => {
      const issuedAt = unixToIso(inv.created);
      const dueAt = unixToIso(inv.due_date);
      const statusTransitions = (inv.status_transitions ?? {}) as Record<string, unknown>;
      const paidAt = unixToIso(statusTransitions.paid_at);
      const amountCents =
        typeof inv.amount_paid === "number" && inv.status === "paid"
          ? inv.amount_paid
          : typeof inv.amount_due === "number"
            ? inv.amount_due
            : typeof inv.total === "number"
              ? inv.total
              : 0;
      const periodStartIso = unixToIso(inv.period_start) ?? issuedAt;
      return {
        externalId: String(inv.id ?? ""),
        invoiceNumber: typeof inv.number === "string" && inv.number ? inv.number : String(inv.id ?? "STRIPE"),
        periodYm: isoToPeriodYm(periodStartIso, fallbackYm),
        amountCents,
        status: mapStripeStatus(inv.status, dueAt, nowIso),
        provider: "stripe",
        paymentUrl: typeof inv.hosted_invoice_url === "string" ? inv.hosted_invoice_url : null,
        issuedAt,
        dueAt,
        paidAt,
      };
    });

    if (opts.periodYm) {
      return mapped.filter((inv) => inv.periodYm === opts.periodYm);
    }
    return mapped;
  }

  async createDraftInvoice(req: CreateDraftInvoiceRequest): Promise<RemoteInvoice> {
    if (!req.customerId) {
      throw new Error("Stripe customerId is required to create a remote draft invoice");
    }
    const form = new URLSearchParams({
      customer: req.customerId,
      auto_advance: "false", // Human-gated: never auto-finalize or auto-send.
      description: req.description,
    });
    const res = await this.fetchImpl(`${this.baseUrl}/v1/invoices`, {
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!res.ok) {
      throw new Error(`Stripe createDraftInvoice failed with HTTP ${res.status}`);
    }
    const inv = (await res.json()) as Record<string, unknown>;
    return {
      externalId: String(inv.id ?? ""),
      invoiceNumber: typeof inv.number === "string" && inv.number ? inv.number : req.invoiceNumber,
      periodYm: req.periodYm,
      amountCents: req.amountCents,
      status: "draft",
      provider: "stripe",
      paymentUrl: typeof inv.hosted_invoice_url === "string" ? inv.hosted_invoice_url : null,
      issuedAt: unixToIso(inv.created),
      dueAt: unixToIso(inv.due_date),
      paidAt: null,
    };
  }
}

/**
 * Manual ledger billing adapter: works purely against local state (or seeded
 * remote snapshots in tests) with zero external network calls.
 */
export class ManualBillingProvider implements BillingProvider {
  readonly name: InvoiceProvider = "manual";
  private readonly snapshots: RemoteInvoice[];

  constructor(snapshots: RemoteInvoice[] = []) {
    this.snapshots = snapshots;
  }

  async listRemoteInvoices(opts: { periodYm?: string } = {}): Promise<RemoteInvoice[]> {
    if (opts.periodYm) {
      return this.snapshots.filter((inv) => inv.periodYm === opts.periodYm);
    }
    return [...this.snapshots];
  }
}

export interface InvoiceLineItem {
  label: string;
  amountCents: number;
  contractId?: string;
}

export interface DraftMonthlyInvoiceOptions extends DbOption {
  periodYm?: string;
  /** ISO date string used to check billing_day (defaults to now). */
  now?: string;
  /** If true, draft even if today's day-of-month != engagement.billingDay. */
  force?: boolean;
  provider?: InvoiceProvider;
}

export interface DraftMonthlyInvoiceResult {
  engagementId: string;
  periodYm: string;
  created: boolean;
  skippedReason?: string;
  humanGated: true;
  invoice: StoredInvoice | null;
  lineItems: InvoiceLineItem[];
}

function selectActiveBaseContract(contracts: StoredContract[]): StoredContract | undefined {
  const signed = contracts.filter((c) => c.status === "signed" && c.kind !== "change_order");
  return signed[0];
}

function selectSignedChangeOrdersForPeriod(contracts: StoredContract[], periodYm: string): StoredContract[] {
  return contracts.filter(
    (c) =>
      c.kind === "change_order" &&
      c.status === "signed" &&
      typeof c.monthlyFeeCents === "number" &&
      c.monthlyFeeCents > 0 &&
      (!c.effectiveDate || c.effectiveDate.startsWith(periodYm)),
  );
}

/**
 * Human-gated monthly invoice drafting on `billing_day`.
 * Generates a `draft` invoice matching the active contract's `monthlyFeeCents`
 * plus any signed `change_order` line items for the period. NEVER auto-sends.
 */
export function draftMonthlyInvoiceForEngagement(
  engagementId: string,
  options: DraftMonthlyInvoiceOptions = {},
): DraftMonthlyInvoiceResult {
  const engagement = getEngagement(engagementId, options);
  if (!engagement) {
    throw new Error(`Engagement not found: ${engagementId}`);
  }
  const nowIso = options.now ?? new Date().toISOString();
  const periodYm = options.periodYm ?? nowIso.slice(0, 7);
  const dayOfMonth = Number.parseInt(nowIso.slice(8, 10), 10);

  if (!options.force && engagement.billingDay != null && dayOfMonth !== engagement.billingDay) {
    return {
      engagementId,
      periodYm,
      created: false,
      skippedReason: `Today (day ${dayOfMonth}) is not billing_day (${engagement.billingDay})`,
      humanGated: true,
      invoice: null,
      lineItems: [],
    };
  }

  const existing = listInvoices({ engagementId, periodYm }, options);
  const firstExisting = existing[0];
  if (firstExisting) {
    return {
      engagementId,
      periodYm,
      created: false,
      skippedReason: `Invoice already exists for ${periodYm} (${firstExisting.invoiceNumber})`,
      humanGated: true,
      invoice: firstExisting,
      lineItems: [],
    };
  }

  const contracts = listContracts({ engagementId }, options);
  const baseContract = selectActiveBaseContract(contracts);
  const baseFeeCents = baseContract?.monthlyFeeCents ?? engagement.monthlyFeeCents;
  const lineItems: InvoiceLineItem[] = [
    {
      label: baseContract ? `${baseContract.title} (${periodYm})` : `${engagement.clientName} Retainer (${periodYm})`,
      amountCents: baseFeeCents,
      contractId: baseContract?.id,
    },
  ];

  const changeOrders = selectSignedChangeOrdersForPeriod(contracts, periodYm);
  for (const co of changeOrders) {
    lineItems.push({
      label: `Change Order: ${co.title}`,
      amountCents: co.monthlyFeeCents ?? 0,
      contractId: co.id,
    });
  }

  const totalCents = lineItems.reduce((sum, item) => sum + item.amountCents, 0);
  const slug = engagement.clientName
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "")
    .slice(0, 6) || "INV";
  const invoiceNumber = `INV-${slug}-${periodYm.replace("-", "")}`;

  const invoice = upsertInvoice(
    {
      engagementId,
      contractId: baseContract?.id ?? null,
      invoiceNumber,
      periodYm,
      amountCents: totalCents,
      status: "draft", // Strictly human-gated: never auto-sent.
      provider: options.provider ?? "manual",
      issuedAt: null,
      dueAt: null,
      paidAt: null,
    },
    { db: options.db, now: nowIso },
  );

  return {
    engagementId,
    periodYm,
    created: true,
    humanGated: true,
    invoice,
    lineItems,
  };
}

export interface SyncInvoicesOptions extends DbOption {
  customerId?: string;
  periodYm?: string;
  sinceIso?: string;
  /** When true, also runs human-gated monthly draft check on billing_day. */
  draftIfBillingDay?: boolean;
  forceDraft?: boolean;
  now?: string;
}

export interface SyncInvoicesResult {
  engagementId: string;
  provider: InvoiceProvider;
  syncedCount: number;
  invoices: StoredInvoice[];
  draftedInvoice: StoredInvoice | null;
  driftFindings: DriftFinding[];
}

/**
 * Pulls remote invoices from the configured BillingProvider, upserts them into
 * SQLite, optionally stages a human-gated monthly draft on billing_day, and
 * refreshes drift flags on every invoice for the engagement.
 */
export async function syncEngagementInvoices(
  engagementId: string,
  provider: BillingProvider,
  options: SyncInvoicesOptions = {},
): Promise<SyncInvoicesResult> {
  const engagement = getEngagement(engagementId, options);
  if (!engagement) {
    throw new Error(`Engagement not found: ${engagementId}`);
  }
  const nowIso = options.now ?? new Date().toISOString();
  const remoteInvoices = await provider.listRemoteInvoices({
    customerId: options.customerId,
    periodYm: options.periodYm,
    sinceIso: options.sinceIso,
  });

  const existingLocal = listInvoices({ engagementId }, options);
  const byExternalId = new Map<string, StoredInvoice>();
  const byNumberPeriod = new Map<string, StoredInvoice>();
  for (const inv of existingLocal) {
    if (inv.externalId) byExternalId.set(inv.externalId, inv);
    byNumberPeriod.set(`${inv.invoiceNumber}::${inv.periodYm}`, inv);
  }

  const contracts = listContracts({ engagementId }, options);
  const activeContract = selectActiveBaseContract(contracts);

  let syncedCount = 0;
  for (const remote of remoteInvoices) {
    const matched =
      (remote.externalId ? byExternalId.get(remote.externalId) : undefined) ??
      byNumberPeriod.get(`${remote.invoiceNumber}::${remote.periodYm}`);

    upsertInvoice(
      {
        id: matched?.id,
        engagementId,
        contractId: matched?.contractId ?? activeContract?.id ?? null,
        invoiceNumber: remote.invoiceNumber,
        periodYm: remote.periodYm,
        amountCents: remote.amountCents,
        status: remote.status,
        provider: remote.provider,
        externalId: remote.externalId || null,
        paymentUrl: remote.paymentUrl ?? null,
        issuedAt: remote.issuedAt ?? null,
        dueAt: remote.dueAt ?? null,
        paidAt: remote.paidAt ?? null,
      },
      { db: options.db, now: nowIso },
    );
    syncedCount += 1;
  }

  let draftedInvoice: StoredInvoice | null = null;
  if (options.draftIfBillingDay || options.forceDraft) {
    const draftResult = draftMonthlyInvoiceForEngagement(engagementId, {
      db: options.db,
      periodYm: options.periodYm,
      now: nowIso,
      force: options.forceDraft,
      provider: provider.name,
    });
    if (draftResult.created) {
      draftedInvoice = draftResult.invoice;
    }
  }

  const driftReport = detectEngagementDrift(engagementId, {
    db: options.db,
    periodYm: options.periodYm,
    asOfDate: nowIso.slice(0, 10),
    persistInvoiceFlags: true,
  });

  return {
    engagementId,
    provider: provider.name,
    syncedCount,
    invoices: listInvoices({ engagementId, periodYm: options.periodYm }, options),
    draftedInvoice,
    driftFindings: driftReport?.findings ?? [],
  };
}
