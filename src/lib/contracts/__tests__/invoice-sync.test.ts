import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  ManualBillingProvider,
  StripeBillingProvider,
  draftMonthlyInvoiceForEngagement,
  syncEngagementInvoices,
} from "../invoice-sync.js";
import type { FetchLike } from "../esign.js";
import { createContract, ensureEngagementSchema, upsertEngagement } from "../../store/engagements.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

function createTestDb(): DatabaseSyncType {
  const db = new DatabaseSync(":memory:");
  ensureEngagementSchema(db);
  return db;
}

describe("Billing / Invoice Sync Adapter", () => {
  it("stages a human-gated draft invoice on billing_day including signed change orders and never auto-sends", () => {
    const db = createTestDb();
    const engagement = upsertEngagement(
      {
        clientName: "Cadex Legacy",
        status: "active",
        billingDay: 15,
        monthlyFeeCents: 600000,
        monthlyHoursCap: 20,
      },
      { db },
    );
    createContract(
      {
        engagementId: engagement.id,
        kind: "msa",
        status: "signed",
        title: "July MSA",
        monthlyFeeCents: 600000,
      },
      { db },
    );
    createContract(
      {
        engagementId: engagement.id,
        kind: "change_order",
        status: "signed",
        title: "SSO Migration Add-on",
        monthlyFeeCents: 150000,
        effectiveDate: "2026-12-05",
      },
      { db },
    );

    // Off billing_day -> skipped
    const skipped = draftMonthlyInvoiceForEngagement(engagement.id, {
      db,
      now: "2026-12-10T10:00:00Z",
    });
    expect(skipped.created).toBe(false);
    expect(skipped.invoice).toBeNull();
    expect(skipped.humanGated).toBe(true);

    // On billing_day -> created as draft with base + change order
    const drafted = draftMonthlyInvoiceForEngagement(engagement.id, {
      db,
      now: "2026-12-15T10:00:00Z",
    });
    expect(drafted.created).toBe(true);
    expect(drafted.humanGated).toBe(true);
    expect(drafted.invoice?.status).toBe("draft");
    expect(drafted.invoice?.amountCents).toBe(750000);
    expect(drafted.lineItems).toHaveLength(2);

    // Idempotent second call -> does not duplicate
    const second = draftMonthlyInvoiceForEngagement(engagement.id, {
      db,
      now: "2026-12-15T12:00:00Z",
    });
    expect(second.created).toBe(false);
    expect(second.invoice?.id).toBe(drafted.invoice?.id);
  });

  it("syncs remote Stripe invoices, persists drift flags, and never leaks apiKey", async () => {
    const db = createTestDb();
    const engagement = upsertEngagement(
      {
        clientName: "Delta Systems",
        status: "active",
        billingDay: 1,
        monthlyFeeCents: 800000,
      },
      { db },
    );
    createContract(
      {
        engagementId: engagement.id,
        kind: "msa",
        status: "signed",
        title: "Delta MSA",
        monthlyFeeCents: 800000,
      },
      { db },
    );

    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/v1/invoices")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "in_12345",
                number: "DELTA-2026-12",
                status: "paid",
                amount_paid: 700000, // Mismatch vs 800000 contract rate -> triggers paid_rate_mismatch
                created: 1796083200, // 2026-12-01T00:00:00Z
                period_start: 1796083200,
                hosted_invoice_url: "https://invoice.stripe.com/i/acct/test",
                status_transitions: { paid_at: 1796169600 },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const stripe = new StripeBillingProvider({
      apiKey: "sk_test_super_secret_key",
      fetch: fakeFetch,
    });

    const result = await syncEngagementInvoices(engagement.id, stripe, {
      db,
      customerId: "cus_delta",
      periodYm: "2026-12",
      now: "2026-12-15T00:00:00Z",
    });

    expect(result.syncedCount).toBe(1);
    expect(result.invoices).toHaveLength(1);
    expect(result.invoices[0]?.externalId).toBe("in_12345");
    expect(result.invoices[0]?.status).toBe("paid");
    expect(result.driftFindings.some((f) => f.code === "paid_rate_mismatch")).toBe(true);
    expect(result.invoices[0]?.driftFlags.some((f) => f.code === "paid_rate_mismatch")).toBe(true);
    expect(JSON.stringify(result)).not.toContain("sk_test_super_secret_key");
  });

  it("syncs manual ledger snapshots and drafts when forceDraft is true", async () => {
    const db = createTestDb();
    const engagement = upsertEngagement(
      { clientName: "Echo Labs", status: "active", billingDay: 20, monthlyFeeCents: 500000 },
      { db },
    );

    const manual = new ManualBillingProvider();
    const result = await syncEngagementInvoices(engagement.id, manual, {
      db,
      periodYm: "2026-12",
      forceDraft: true,
      now: "2026-12-15T00:00:00Z",
    });

    expect(result.draftedInvoice?.status).toBe("draft");
    expect(result.draftedInvoice?.amountCents).toBe(500000);
    expect(result.invoices).toHaveLength(1);
  });
});
