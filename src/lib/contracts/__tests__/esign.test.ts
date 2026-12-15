import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  DocuSealESignProvider,
  ManualESignProvider,
  recordManualSignedPdf,
  sendContractForSignature,
  syncContractSignatureStatus,
  type FetchLike,
} from "../esign.js";
import { createContract, ensureEngagementSchema, upsertEngagement } from "../../store/engagements.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

function createTestDb(): DatabaseSyncType {
  const db = new DatabaseSync(":memory:");
  ensureEngagementSchema(db);
  return db;
}

describe("ESignProvider (DocuSeal + manual fallback)", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "gigradar-esign-test-"));
    tempDirs.push(dir);
    return dir;
  }

  it("sends a contract via DocuSeal, polls status, and archives the signed PDF without leaking apiKey", async () => {
    const db = createTestDb();
    const archiveDir = makeTempDir();
    const engagement = upsertEngagement(
      { clientName: "Acme Corp", status: "active", monthlyFeeCents: 1000000, monthlyHoursCap: 40 },
      { db },
    );
    const contract = createContract(
      {
        engagementId: engagement.id,
        kind: "msa",
        title: "Acme Master Services Agreement",
        sourceMd: "# MSA\n\nEffective {{start_date}} for {{client_name}}.",
        brackets: { start_date: "2026-12-01", client_name: "Acme Corp" },
      },
      { db },
    );

    const signedPdfBytes = Buffer.from("%PDF-1.4\n%SIGNED-ACME\n%%EOF", "utf8");
    const calls: Array<{ url: string; method: string }> = [];
    const fakeFetch: FetchLike = async (input, init) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET" });
      if (url.endsWith("/api/submissions/pdf")) {
        return new Response(
          JSON.stringify({
            id: 4242,
            status: "sent",
            embed_src: "https://sign.local/s/4242",
            created_at: "2026-12-15T00:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/submissions/4242")) {
        return new Response(
          JSON.stringify({
            id: 4242,
            status: "completed",
            completed_at: "2026-12-16T12:00:00Z",
            combined_document_url: "https://sign.local/files/4242-signed.pdf",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/files/4242-signed.pdf")) {
        return new Response(signedPdfBytes, { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    };

    const provider = new DocuSealESignProvider({
      baseUrl: "https://sign.local",
      apiKey: "super-secret-docuseal-token",
      fetch: fakeFetch,
    });

    const sent = await sendContractForSignature(contract.id, provider, {
      db,
      outputDir: archiveDir,
      signers: [{ name: "Jane Doe", email: "jane@acme.example" }],
    });

    expect(sent.envelope.provider).toBe("docuseal");
    expect(sent.envelope.envelopeId).toBe("4242");
    expect(sent.contract.status).toBe("sent");
    expect(sent.contract.esignEnvelopeId).toBe("4242");
    expect(sent.contract.renderedPdfPath).toBeTruthy();

    const synced = await syncContractSignatureStatus(contract.id, provider, {
      db,
      archiveDir,
    });

    expect(synced.contract.status).toBe("signed");
    expect(synced.contract.signedAt).toBe("2026-12-16T12:00:00Z");
    expect(synced.archivedSignedPdfPath).toBeTruthy();
    expect(readFileSync(synced.archivedSignedPdfPath!).equals(signedPdfBytes)).toBe(true);
    expect(JSON.stringify(synced)).not.toContain("super-secret-docuseal-token");
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses to send a contract with unresolved brackets", async () => {
    const db = createTestDb();
    const engagement = upsertEngagement({ clientName: "Beta LLC", status: "prospect" }, { db });
    const contract = createContract(
      {
        engagementId: engagement.id,
        kind: "sow",
        title: "Beta SOW",
        sourceMd: "Monthly fee: {{monthly_fee}} starting {{start_date}}",
        brackets: { monthly_fee: "$5,000" },
      },
      { db },
    );

    const provider = new ManualESignProvider();
    await expect(
      sendContractForSignature(contract.id, provider, {
        db,
        signers: [{ name: "Bob", email: "bob@beta.example" }],
      }),
    ).rejects.toThrow(/start_date/);
  });

  it("supports manual fallback + signed PDF upload archiving", async () => {
    const db = createTestDb();
    const archiveDir = makeTempDir();
    const engagement = upsertEngagement({ clientName: "Gamma Inc", status: "active" }, { db });
    const contract = createContract(
      {
        engagementId: engagement.id,
        kind: "retainer_continuation",
        title: "Gamma Retainer Continuation",
        sourceMd: "# Continuation\n\nAgreed for {{period}}.",
        brackets: { period: "2027-Q1" },
      },
      { db },
    );

    const provider = new ManualESignProvider();
    const sent = await sendContractForSignature(contract.id, provider, {
      db,
      outputDir: archiveDir,
      signers: [{ name: "Gina", email: "gina@gamma.example" }],
    });
    expect(sent.contract.status).toBe("sent");
    expect(sent.contract.esignProvider).toBe("manual");

    const uploadedPdf = Buffer.from("%PDF-1.4\n%MANUAL-SIGNED\n%%EOF", "utf8");
    const signed = recordManualSignedPdf(contract.id, uploadedPdf, {
      db,
      archiveDir,
      signedAt: "2026-12-18T10:00:00Z",
    });
    expect(signed.status).toBe("signed");
    expect(signed.signedPdfPath).toMatch(/-SIGNED\.pdf$/);
    expect(readFileSync(signed.signedPdfPath!).equals(uploadedPdf)).toBe(true);
  });
});
