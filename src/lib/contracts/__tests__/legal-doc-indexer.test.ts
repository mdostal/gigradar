import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
  GitHubRepoLegalDocSource,
  GmailThreadLegalDocSource,
  GoogleDriveLegalDocSource,
  LocalRepoLegalDocSource,
  classifyLegalDocument,
  indexLegalDocuments,
} from "../legal-doc-indexer.js";
import type { FetchLike } from "../esign.js";
import { ensureEngagementSchema, listContracts, upsertEngagement } from "../../store/engagements.js";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

function createTestDb(): DatabaseSyncType {
  const db = new DatabaseSync(":memory:");
  ensureEngagementSchema(db);
  return db;
}

describe("Read-only Legal Doc Indexer", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies legal documents by filename", () => {
    expect(classifyLegalDocument("Client-MSA-SIGNED.pdf")).toEqual({
      category: "signed_pdf",
      inferredKind: "msa",
      inferredStatus: "signed",
    });
    expect(classifyLegalDocument("Retainer-Continuation-DRAFT-2026-12-07.md")).toEqual({
      category: "draft_md",
      inferredKind: "retainer_continuation",
      inferredStatus: "draft",
    });
    expect(classifyLegalDocument("Change-Order-02.pdf")).toEqual({
      category: "contract_pdf",
      inferredKind: "change_order",
      inferredStatus: "draft",
    });
    expect(classifyLegalDocument("Invoice-2026-12.pdf").category).toBe("invoice_pdf");
  });

  it("indexes local repo, GitHub repo, Google Drive, and Gmail read-only and syncs idempotently to SQLite", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "gigradar-legal-repo-"));
    tempDirs.push(repoDir);
    mkdirSync(join(repoDir, "legal"), { recursive: true });
    mkdirSync(join(repoDir, "node_modules"), { recursive: true });
    writeFileSync(join(repoDir, "legal", "Retainer-Continuation-DRAFT.md"), "# Continuation Draft\n");
    writeFileSync(join(repoDir, "legal", "Client-MSA-SIGNED.pdf"), "%PDF-1.4\n%%EOF");
    writeFileSync(join(repoDir, "README.md"), "Ignore non-legal readme");
    writeFileSync(join(repoDir, "node_modules", "contract.md"), "Ignore node_modules");

    const localSource = new LocalRepoLegalDocSource({ rootDir: repoDir, label: "local-client-repo" });

    const githubFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          tree: [
            { path: "contracts/Change-Order-01-SIGNED.pdf", type: "blob", sha: "sha-co-01" },
            { path: "src/index.ts", type: "blob", sha: "sha-src" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const githubSource = new GitHubRepoLegalDocSource({
      repo: "example/client-repo",
      branch: "main",
      fetch: githubFetch,
    });

    const driveFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          files: [
            {
              id: "drv_1",
              name: "SOW-2026-SIGNED.pdf",
              modifiedTime: "2026-12-01T00:00:00Z",
              md5Checksum: "md5-sow-1",
              webViewLink: "https://drive.google.com/file/d/drv_1/view",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const driveSource = new GoogleDriveLegalDocSource({
      folderId: "folder_123",
      accessToken: "secret-drive-token",
      fetch: driveFetch,
    });

    const gmailFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ messages: [{ id: "m1", threadId: "t1" }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: "m1",
          threadId: "t1",
          internalDate: String(Date.parse("2026-12-10T00:00:00Z")),
          payload: {
            headers: [{ name: "Subject", value: "Signed Addendum" }],
            parts: [{ filename: "Addendum-2026-SIGNED.pdf" }],
          },
        }),
        { status: 200 },
      );
    };
    const gmailSource = new GmailThreadLegalDocSource({
      query: "has:attachment contract",
      accessToken: "secret-gmail-token",
      fetch: gmailFetch,
    });

    const db = createTestDb();
    const engagement = upsertEngagement({ clientName: "Sync Client", status: "active" }, { db });

    const first = await indexLegalDocuments([localSource, githubSource, driveSource, gmailSource], {
      db,
      engagementId: engagement.id,
    });
    expect(first.errors).toEqual([]);
    expect(first.documents).toHaveLength(5);
    expect(listContracts({ engagementId: engagement.id }, { db })).toHaveLength(5);

    // Re-running is idempotent: no duplicate contract rows created.
    const second = await indexLegalDocuments([localSource, githubSource, driveSource, gmailSource], {
      db,
      engagementId: engagement.id,
    });
    expect(second.errors).toEqual([]);
    expect(listContracts({ engagementId: engagement.id }, { db })).toHaveLength(5);
  });
});
