import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ContractCompilationError,
  compileContractMarkdown,
  compileContractMarkdownOrThrow,
  computeContractHash,
  detectAllEngagementsDrift,
  detectEngagementDrift,
  extractTemplateBrackets,
  renderContractHtml,
  renderContractPdf,
} from "../index.js";
import {
  createContract,
  createContractObligation,
  ensureEngagementSchema,
  getInvoice,
  logTimeEntry,
  upsertEngagement,
  upsertInvoice,
} from "../../store/index.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

function memDb(): DatabaseSyncType {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  ensureEngagementSchema(db);
  return db;
}

describe("typed Markdown bracket compiler (PANT-2594)", () => {
  const TEMPLATE = `# Retainer Continuation Addendum

Client: {{client_name}}
Effective Date: {{start_date:date}}
Billing Day: {{billing_day:integer}}
Monthly Fee: {{monthly_fee:currency_cents}}
Monthly Cap: {{monthly_hours_cap:number}} hours
Auto-Renew: {{auto_renew:boolean}}

{{#option portfolio_exchange}}
## Portfolio Exchange
Client agrees to provide a testimonial by {{exchange_deadline:date}}.
{{/option}}
`;

  it("extracts declared brackets and option blocks", () => {
    const extracted = extractTemplateBrackets(TEMPLATE);
    expect(extracted.options).toEqual(["portfolio_exchange"]);
    expect(extracted.brackets.map((b) => [b.name, b.type])).toEqual([
      ["client_name", "string"],
      ["start_date", "date"],
      ["billing_day", "integer"],
      ["monthly_fee", "currency_cents"],
      ["monthly_hours_cap", "number"],
      ["auto_renew", "boolean"],
      ["exchange_deadline", "date"],
    ]);
  });

  it("compiles all typed brackets and selected option blocks cleanly", () => {
    const res = compileContractMarkdown(TEMPLATE, {
      selectedOptions: ["portfolio_exchange"],
      values: {
        client_name: "Acme Legacy",
        start_date: "2026-12-01",
        billing_day: 5,
        monthly_fee: 650_000,
        monthly_hours_cap: 25.5,
        auto_renew: true,
        exchange_deadline: "2027-01-15",
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdown).toContain("Client: Acme Legacy");
    expect(res.markdown).toContain("Effective Date: 2026-12-01");
    expect(res.markdown).toContain("Billing Day: 5");
    expect(res.markdown).toContain("Monthly Fee: $6,500.00");
    expect(res.markdown).toContain("Monthly Cap: 25.5 hours");
    expect(res.markdown).toContain("Auto-Renew: Yes");
    expect(res.markdown).toContain("testimonial by 2027-01-15");
    expect(res.includedOptions).toEqual(["portfolio_exchange"]);
  });

  it("omits unselected option blocks so their inner brackets are not required", () => {
    const res = compileContractMarkdown(TEMPLATE, {
      values: {
        client_name: "Acme Legacy",
        start_date: "2026-12-01",
        billing_day: 1,
        monthly_fee: 500_000,
        monthly_hours_cap: 20,
        auto_renew: false,
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.markdown).not.toContain("Portfolio Exchange");
    expect(res.includedOptions).toEqual([]);
  });

  it("refuses unresolved brackets and invalid types", () => {
    const res = compileContractMarkdown(TEMPLATE, {
      values: {
        client_name: "   ",
        start_date: "not-a-date",
        billing_day: 1.5,
        monthly_fee: -100,
        monthly_hours_cap: "abc",
        auto_renew: "maybe",
      },
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.unresolvedBrackets).toContain("client_name");
    expect(res.errors.length).toBeGreaterThanOrEqual(6);

    expect(() =>
      compileContractMarkdownOrThrow("Hello {{missing_field}}", { values: {} }),
    ).toThrow(ContractCompilationError);
  });

  it("refuses stray malformed brackets remaining in output", () => {
    const res = compileContractMarkdown("Hello {{unclosed_option #bad}}", { values: {} });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors[0]?.kind).toBe("stray_bracket");
  });
});

describe("Markdown -> HTML -> signable PDF renderer (PANT-2594)", () => {
  const SAMPLE_MD = `# Master Services Agreement

## 1. Scope of Services

Provider shall deliver **engineering advisory** and *maintenance* services.

- Architecture reviews
- Production bug fixes

1. Monthly invoice issued on day 1
2. Payment due within 15 days

---

## 2. Fees

Monthly retainer fee is $6,500.00 for up to 25 hours per month.
`;

  it("renders print-grade HTML with deterministic hash and signature blocks", () => {
    const { html, contentHash } = renderContractHtml(SAMPLE_MD, {
      title: "Acme MSA",
      version: 2,
      effectiveDate: "2026-12-01",
      parties: [
        { role: "Service Provider", name: "Jane Doe", company: "Doe LLC" },
        { role: "Client", name: "John Smith", company: "Acme Corp" },
      ],
    });

    expect(contentHash).toBe(computeContractHash(SAMPLE_MD));
    expect(html).toContain("<h1>Master Services Agreement</h1>");
    expect(html).toContain("<strong>engineering advisory</strong>");
    expect(html).toContain("Version 2");
    expect(html).toContain(contentHash);
    expect(html).toContain("signature-block");
    expect(html).toContain("Jane Doe");
    expect(html).toContain("Acme Corp");
  });

  it("renders a deterministic valid PDF buffer with header/footer and signature block", () => {
    const first = renderContractPdf(SAMPLE_MD, {
      title: "Acme MSA",
      version: 1,
      effectiveDate: "2026-12-01",
    });
    const second = renderContractPdf(SAMPLE_MD, {
      title: "Acme MSA",
      version: 1,
      effectiveDate: "2026-12-01",
    });

    expect(first.pdfBuffer.equals(second.pdfBuffer)).toBe(true);
    const pdfText = first.pdfBuffer.toString("latin1");
    expect(pdfText.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdfText).toContain("%%EOF");
    expect(pdfText).toContain("SIGNATURES");
    expect(pdfText).toContain(`Hash ${first.contentHash}`);
    expect(first.pageCount).toBeGreaterThanOrEqual(1);
  });
});

describe("contract <-> invoice drift detector (PANT-2594)", () => {
  it("flags missing continuation addendum, rate mismatch, cap warnings, overdue invoice, and overdue obligation", () => {
    const db = memDb();
    upsertEngagement(
      {
        id: "eng_cadex",
        clientName: "CADEX Legacy",
        status: "month_to_month",
        monthlyFeeCents: 600_000,
        monthlyHoursCap: 20,
      },
      { db },
    );

    const msa = createContract(
      {
        engagementId: "eng_cadex",
        kind: "msa",
        title: "July MSA",
        status: "signed",
        monthlyFeeCents: 600_000,
        effectiveDate: "2026-07-01",
        expiresAt: "2026-11-30",
        signedAt: "2026-07-01T00:00:00Z",
      },
      { db },
    );

    createContractObligation(
      {
        contractId: msa.id,
        kind: "testimonial",
        description: "Section 6 Portfolio Exchange",
        dueDate: "2026-12-01",
        status: "pending",
      },
      { db },
    );

    // 19h / 20h = 95% -> retainer_cap_critical_95
    logTimeEntry({ engagementId: "eng_cadex", periodYm: "2026-12", hours: 19 }, { db });

    const inv = upsertInvoice(
      {
        id: "inv_dec",
        engagementId: "eng_cadex",
        contractId: msa.id,
        invoiceNumber: "INV-2026-12",
        periodYm: "2026-12",
        amountCents: 550_000, // mismatch vs 600_000
        status: "sent",
        dueAt: "2026-12-05", // 10 days overdue as of 2026-12-15
      },
      { db },
    );

    const report = detectEngagementDrift("eng_cadex", {
      db,
      periodYm: "2026-12",
      asOfDate: "2026-12-15",
      persistInvoiceFlags: true,
    });

    expect(report).not.toBeNull();
    const codes = report!.findings.map((f) => f.code);
    expect(codes).toContain("missing_continuation_addendum");
    expect(codes).toContain("retainer_cap_critical_95");
    expect(codes).toContain("paid_rate_mismatch");
    expect(codes).toContain("overdue_invoice");
    expect(codes).toContain("overdue_obligation");

    const overdueInvFinding = report!.findings.find((f) => f.code === "overdue_invoice");
    expect(overdueInvFinding?.severity).toBe("critical");

    // Persisted invoice flags
    const storedInv = getInvoice(inv.id, { db });
    expect(storedInv?.driftFlags.map((f) => f.code)).toEqual(["paid_rate_mismatch", "overdue_invoice"]);

    // Fleet-wide scan
    const allReports = detectAllEngagementsDrift({ db, periodYm: "2026-12", asOfDate: "2026-12-15" });
    expect(allReports).toHaveLength(1);
  });
});
