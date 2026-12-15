import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  createContract,
  createContractObligation,
  deleteEngagement,
  ensureEngagementSchema,
  getContract,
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
} from "../index.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as typeof import("node:sqlite");

function memDb(): DatabaseSyncType {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  ensureEngagementSchema(db);
  return db;
}

describe("engagements store (PANT-2594)", () => {
  it("creates schema idempotently and supports engagement CRUD", () => {
    const db = memDb();
    ensureEngagementSchema(db); // idempotent second call

    const created = upsertEngagement(
      {
        id: "eng_acme",
        clientName: "Acme Corp",
        rolodexIds: ["per_1", "per_2"],
        status: "active",
        billingCadence: "monthly",
        billingDay: 1,
        monthlyFeeCents: 600_000,
        monthlyHoursCap: 40,
        noticeDays: 30,
        repoLinks: ["https://github.com/example/acme"],
        driveLinks: ["https://drive.google.com/drive/folders/123"],
      },
      { db, now: "2026-12-01T00:00:00Z" },
    );

    expect(created.id).toBe("eng_acme");
    expect(created.clientName).toBe("Acme Corp");
    expect(created.rolodexIds).toEqual(["per_1", "per_2"]);
    expect(created.monthlyFeeCents).toBe(600_000);
    expect(created.monthlyHoursCap).toBe(40);

    const updated = updateEngagementStatus("eng_acme", "month_to_month", {
      db,
      now: "2026-12-05T00:00:00Z",
    });
    expect(updated?.status).toBe("month_to_month");

    expect(listEngagements({ status: "month_to_month" }, { db })).toHaveLength(1);
    expect(listEngagements({ status: "paused" }, { db })).toHaveLength(0);

    expect(deleteEngagement("eng_acme", { db })).toBe(true);
    expect(getEngagement("eng_acme", { db })).toBeNull();
  });

  it("auto-increments contract versions per engagement + kind and updates metadata", () => {
    const db = memDb();
    upsertEngagement({ id: "eng_1", clientName: "Client One", status: "active" }, { db });

    const v1 = createContract(
      {
        engagementId: "eng_1",
        kind: "retainer_continuation",
        title: "Retainer Continuation Addendum",
        brackets: { start_date: "2026-12-01" },
        monthlyFeeCents: 500_000,
      },
      { db },
    );
    const v2 = createContract(
      {
        engagementId: "eng_1",
        parentContractId: v1.id,
        kind: "retainer_continuation",
        title: "Retainer Continuation Addendum (Revised)",
        brackets: { start_date: "2027-01-01" },
        monthlyFeeCents: 550_000,
      },
      { db },
    );
    const msa = createContract(
      {
        engagementId: "eng_1",
        kind: "msa",
        title: "Master Services Agreement",
        status: "signed",
        signedAt: "2026-07-01T12:00:00Z",
      },
      { db },
    );

    expect(v1.version).toBe(1);
    expect(v2.version).toBe(2);
    expect(v2.parentContractId).toBe(v1.id);
    expect(msa.version).toBe(1);

    const signedV2 = updateContract(
      v2.id,
      { status: "signed", signedAt: "2026-12-10T10:00:00Z", signedPdfPath: "/tmp/signed.pdf" },
      { db },
    );
    expect(signedV2?.status).toBe("signed");
    expect(getContract(v2.id, { db })?.signedPdfPath).toBe("/tmp/signed.pdf");

    const allForEng = listContracts({ engagementId: "eng_1" }, { db });
    expect(allForEng).toHaveLength(3);
  });

  it("tracks contract obligations and marks completion timestamps", () => {
    const db = memDb();
    upsertEngagement({ id: "eng_1", clientName: "Client One" }, { db });
    const ctr = createContract({ engagementId: "eng_1", kind: "msa", title: "MSA" }, { db });

    const obl = createContractObligation(
      {
        contractId: ctr.id,
        kind: "testimonial",
        description: "Section 6 portfolio exchange testimonial",
        dueDate: "2026-12-10",
      },
      { db },
    );
    expect(obl.status).toBe("pending");
    expect(listContractObligations({ engagementId: "eng_1" }, { db })).toHaveLength(1);

    const completed = updateContractObligation(
      obl.id,
      { status: "completed", evidenceUrl: "https://example.com/review" },
      { db, now: "2026-12-11T00:00:00Z" },
    );
    expect(completed?.status).toBe("completed");
    expect(completed?.completedAt).toBe("2026-12-11T00:00:00Z");
    expect(completed?.evidenceUrl).toBe("https://example.com/review");
  });

  it("tracks retainer time entries and calculates 75%, 95%, and over_cap thresholds", () => {
    const db = memDb();
    upsertEngagement(
      { id: "eng_1", clientName: "Client One", status: "active", monthlyHoursCap: 20 },
      { db },
    );

    logTimeEntry({ engagementId: "eng_1", periodYm: "2026-12", hours: 10, category: "maintenance" }, { db });
    logTimeEntry(
      { engagementId: "eng_1", periodYm: "2026-12", hours: 3, category: "feature", billableMode: "change_order" },
      { db },
    );
    expect(listTimeEntries({ engagementId: "eng_1", periodYm: "2026-12" }, { db })).toHaveLength(2);

    let burn = getRetainerBurn("eng_1", "2026-12", { db });
    expect(burn.includedHours).toBe(10);
    expect(burn.changeOrderHours).toBe(3);
    expect(burn.totalHours).toBe(13);
    expect(burn.percentUsed).toBe(50);
    expect(burn.warningLevel).toBe("none");

    logTimeEntry({ engagementId: "eng_1", periodYm: "2026-12", hours: 5, category: "bugfix" }, { db });
    burn = getRetainerBurn("eng_1", "2026-12", { db });
    expect(burn.percentUsed).toBe(75);
    expect(burn.warningLevel).toBe("warning_75");

    logTimeEntry({ engagementId: "eng_1", periodYm: "2026-12", hours: 4, category: "advisory" }, { db });
    burn = getRetainerBurn("eng_1", "2026-12", { db });
    expect(burn.percentUsed).toBe(95);
    expect(burn.warningLevel).toBe("critical_95");

    logTimeEntry({ engagementId: "eng_1", periodYm: "2026-12", hours: 2, category: "bugfix" }, { db });
    burn = getRetainerBurn("eng_1", "2026-12", { db });
    expect(burn.includedHours).toBe(21);
    expect(burn.remainingHours).toBe(-1);
    expect(burn.warningLevel).toBe("over_cap");
  });

  it("upserts invoices and persists drift flags", () => {
    const db = memDb();
    upsertEngagement({ id: "eng_1", clientName: "Client One" }, { db });
    const inv = upsertInvoice(
      {
        id: "inv_001",
        engagementId: "eng_1",
        invoiceNumber: "INV-2026-12-001",
        periodYm: "2026-12",
        amountCents: 450_000,
        status: "sent",
        provider: "stripe",
        dueAt: "2026-12-15",
      },
      { db },
    );
    expect(inv.invoiceNumber).toBe("INV-2026-12-001");
    expect(listInvoices({ engagementId: "eng_1" }, { db })).toHaveLength(1);

    const flagged = setInvoiceDriftFlags(
      inv.id,
      [{ code: "paid_rate_mismatch", severity: "warning", message: "Mismatch" }],
      { db },
    );
    expect(flagged?.driftFlags).toHaveLength(1);
    expect(getInvoice(inv.id, { db })?.driftFlags[0]?.code).toBe("paid_rate_mismatch");
  });
});
