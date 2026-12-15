// Read-only legal document indexer across configured client repos (local or
// GitHub), Google Drive folders, and Gmail contract/invoice threads (PANT-2595).
//
// Strictly read-only: never mutates any repo, Drive folder, or Gmail thread.
// Secret boundary: tokens are never logged, returned, or included in errors.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";

import type { DbOption } from "../store/gigs.js";
import {
  createContract,
  listContracts,
  updateContract,
  type ContractKind,
  type ContractStatus,
  type StoredContract,
} from "../store/engagements.js";
import type { FetchLike } from "./esign.js";

export type LegalDocSourceKind = "repo" | "github_repo" | "google_drive" | "gmail";
export type LegalDocCategory = "signed_pdf" | "contract_pdf" | "draft_md" | "invoice_pdf" | "other";

export interface IndexedLegalDocument {
  sourceKind: LegalDocSourceKind;
  sourceLabel: string;
  /** Canonical read-only URI or path identifying the document. */
  sourceUri: string;
  filename: string;
  category: LegalDocCategory;
  inferredKind: ContractKind;
  inferredStatus: ContractStatus;
  modifiedAt?: string;
  contentHash?: string;
  /** Optional raw markdown text for local/readable draft_md files. */
  markdownContent?: string;
  /** Optional external link (e.g. GitHub blob URL, Drive webViewLink, Gmail thread URL). */
  webUrl?: string;
  metadata?: Record<string, string>;
}

export interface LegalDocSource {
  readonly kind: LegalDocSourceKind;
  readonly label: string;
  listDocuments(): Promise<IndexedLegalDocument[]>;
}

const LEGAL_FILENAME_PATTERN =
  /(contract|agreement|msa|sow|retainer|continuation|addendum|amendment|change[-_ ]?order|nda|invoice|proposal)/i;
const SIGNED_PATTERN = /(signed|executed|countersigned|final[-_ ]?signed)/i;
const INVOICE_PATTERN = /(invoice|receipt|billing)/i;

export function isLegalDocumentFilename(filename: string): boolean {
  const ext = extname(filename).toLowerCase();
  if (ext !== ".pdf" && ext !== ".md" && ext !== ".markdown") return false;
  return LEGAL_FILENAME_PATTERN.test(filename);
}

export function classifyLegalDocument(filename: string): {
  category: LegalDocCategory;
  inferredKind: ContractKind;
  inferredStatus: ContractStatus;
} {
  const lower = filename.toLowerCase();
  const ext = extname(lower);
  const isPdf = ext === ".pdf";
  const isMd = ext === ".md" || ext === ".markdown";
  const isSigned = SIGNED_PATTERN.test(lower);

  let category: LegalDocCategory = "other";
  if (isPdf && INVOICE_PATTERN.test(lower)) {
    category = "invoice_pdf";
  } else if (isPdf && isSigned) {
    category = "signed_pdf";
  } else if (isPdf) {
    category = "contract_pdf";
  } else if (isMd) {
    category = "draft_md";
  }

  let inferredKind: ContractKind = "sow";
  if (/(change[-_ ]?order|amendment)/i.test(lower)) {
    inferredKind = "change_order";
  } else if (/(continuation|renewal|addendum|retainer)/i.test(lower)) {
    inferredKind = "retainer_continuation";
  } else if (/(msa|master[-_ ]?services?)/i.test(lower)) {
    inferredKind = "msa";
  }

  const inferredStatus: ContractStatus = isSigned ? "signed" : "draft";
  return { category, inferredKind, inferredStatus };
}

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

const DEFAULT_SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target"]);

export interface LocalRepoSourceOptions {
  rootDir: string;
  label?: string;
  maxDepth?: number;
}

/**
 * Read-only local git/filesystem repository legal document indexer.
 */
export class LocalRepoLegalDocSource implements LegalDocSource {
  readonly kind: LegalDocSourceKind = "repo";
  readonly label: string;
  private readonly rootDir: string;
  private readonly maxDepth: number;

  constructor(options: LocalRepoSourceOptions) {
    this.rootDir = options.rootDir;
    this.label = options.label ?? basename(options.rootDir);
    this.maxDepth = options.maxDepth ?? 6;
  }

  async listDocuments(): Promise<IndexedLegalDocument[]> {
    const docs: IndexedLegalDocument[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > this.maxDepth) return;
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
          walk(join(dir, entry.name), depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        if (!isLegalDocumentFilename(entry.name)) continue;
        const fullPath = join(dir, entry.name);
        const relPath = relative(this.rootDir, fullPath);
        const stats = statSync(fullPath);
        const raw = readFileSync(fullPath);
        const classified = classifyLegalDocument(entry.name);
        docs.push({
          sourceKind: "repo",
          sourceLabel: this.label,
          sourceUri: fullPath,
          filename: entry.name,
          category: classified.category,
          inferredKind: classified.inferredKind,
          inferredStatus: classified.inferredStatus,
          modifiedAt: stats.mtime.toISOString(),
          contentHash: sha256Hex(raw),
          markdownContent: classified.category === "draft_md" ? raw.toString("utf8") : undefined,
          metadata: { relativePath: relPath },
        });
      }
    };
    walk(this.rootDir, 0);
    return docs;
  }
}

export interface GitHubRepoSourceOptions {
  /** Repository slug in `owner/repo` format. */
  repo: string;
  branch?: string;
  token?: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/**
 * Read-only GitHub repository tree indexer (uses GET /repos/:owner/:repo/git/trees/:branch?recursive=1).
 */
export class GitHubRepoLegalDocSource implements LegalDocSource {
  readonly kind: LegalDocSourceKind = "github_repo";
  readonly label: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly token?: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: GitHubRepoSourceOptions) {
    this.repo = options.repo.trim();
    this.label = this.repo;
    this.branch = options.branch ?? "main";
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.github.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async listDocuments(): Promise<IndexedLegalDocument[]> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const url = `${this.baseUrl}/repos/${this.repo}/git/trees/${encodeURIComponent(this.branch)}?recursive=1`;
    const res = await this.fetchImpl(url, { method: "GET", headers });
    if (!res.ok) {
      throw new Error(`GitHub legal doc index failed for ${this.repo} with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { tree?: Array<{ path?: string; type?: string; sha?: string }> };
    const entries = Array.isArray(body.tree) ? body.tree : [];
    const docs: IndexedLegalDocument[] = [];
    for (const item of entries) {
      if (item.type !== "blob" || !item.path) continue;
      const filename = basename(item.path);
      if (!isLegalDocumentFilename(filename)) continue;
      const classified = classifyLegalDocument(filename);
      docs.push({
        sourceKind: "github_repo",
        sourceLabel: this.repo,
        sourceUri: `github://${this.repo}/${this.branch}/${item.path}`,
        filename,
        category: classified.category,
        inferredKind: classified.inferredKind,
        inferredStatus: classified.inferredStatus,
        contentHash: item.sha,
        webUrl: `https://github.com/${this.repo}/blob/${encodeURIComponent(this.branch)}/${item.path}`,
        metadata: { repo: this.repo, path: item.path, branch: this.branch },
      });
    }
    return docs;
  }
}

export interface GoogleDriveSourceOptions {
  folderId: string;
  label?: string;
  accessToken: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/**
 * Read-only Google Drive folder indexer (uses GET /drive/v3/files).
 */
export class GoogleDriveLegalDocSource implements LegalDocSource {
  readonly kind: LegalDocSourceKind = "google_drive";
  readonly label: string;
  private readonly folderId: string;
  private readonly accessToken: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: GoogleDriveSourceOptions) {
    this.folderId = options.folderId;
    this.label = options.label ?? `drive:${options.folderId}`;
    this.accessToken = options.accessToken;
    this.baseUrl = (options.baseUrl ?? "https://www.googleapis.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async listDocuments(): Promise<IndexedLegalDocument[]> {
    const q = `'${this.folderId}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: "files(id,name,mimeType,modifiedTime,md5Checksum,webViewLink)",
      pageSize: "100",
    });
    const res = await this.fetchImpl(`${this.baseUrl}/drive/v3/files?${params.toString()}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      throw new Error(`Google Drive legal doc index failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      files?: Array<{
        id?: string;
        name?: string;
        mimeType?: string;
        modifiedTime?: string;
        md5Checksum?: string;
        webViewLink?: string;
      }>;
    };
    const files = Array.isArray(body.files) ? body.files : [];
    const docs: IndexedLegalDocument[] = [];
    for (const file of files) {
      if (!file.id || !file.name) continue;
      if (!isLegalDocumentFilename(file.name)) continue;
      const classified = classifyLegalDocument(file.name);
      docs.push({
        sourceKind: "google_drive",
        sourceLabel: this.label,
        sourceUri: `gdrive://${file.id}`,
        filename: file.name,
        category: classified.category,
        inferredKind: classified.inferredKind,
        inferredStatus: classified.inferredStatus,
        modifiedAt: file.modifiedTime,
        contentHash: file.md5Checksum,
        webUrl: file.webViewLink,
        metadata: { fileId: file.id, folderId: this.folderId },
      });
    }
    return docs;
  }
}

export interface GmailThreadSourceOptions {
  query: string;
  label?: string;
  accessToken: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

/**
 * Read-only Gmail contract/invoice thread indexer (uses GET /gmail/v1/users/me/messages).
 */
export class GmailThreadLegalDocSource implements LegalDocSource {
  readonly kind: LegalDocSourceKind = "gmail";
  readonly label: string;
  private readonly query: string;
  private readonly accessToken: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: GmailThreadSourceOptions) {
    this.query = options.query;
    this.label = options.label ?? `gmail:${options.query}`;
    this.accessToken = options.accessToken;
    this.baseUrl = (options.baseUrl ?? "https://gmail.googleapis.com").replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async listDocuments(): Promise<IndexedLegalDocument[]> {
    const headers = {
      Authorization: `Bearer ${this.accessToken}`,
      Accept: "application/json",
    };
    const listParams = new URLSearchParams({ q: this.query, maxResults: "50" });
    const listRes = await this.fetchImpl(`${this.baseUrl}/gmail/v1/users/me/messages?${listParams.toString()}`, {
      method: "GET",
      headers,
    });
    if (!listRes.ok) {
      throw new Error(`Gmail legal doc index failed with HTTP ${listRes.status}`);
    }
    const listBody = (await listRes.json()) as { messages?: Array<{ id?: string; threadId?: string }> };
    const messages = Array.isArray(listBody.messages) ? listBody.messages : [];
    const docs: IndexedLegalDocument[] = [];

    for (const msg of messages) {
      if (!msg.id) continue;
      const msgRes = await this.fetchImpl(
        `${this.baseUrl}/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}?format=metadata`,
        { method: "GET", headers },
      );
      if (!msgRes.ok) continue;
      const detail = (await msgRes.json()) as {
        id?: string;
        threadId?: string;
        internalDate?: string;
        payload?: {
          headers?: Array<{ name?: string; value?: string }>;
          parts?: Array<{ filename?: string; body?: { attachmentId?: string } }>;
        };
      };
      const subject =
        detail.payload?.headers?.find((h) => h.name?.toLowerCase() === "subject")?.value ?? "Gmail Thread";
      const modifiedAt =
        detail.internalDate && Number.isFinite(Number(detail.internalDate))
          ? new Date(Number(detail.internalDate)).toISOString()
          : undefined;
      const parts = Array.isArray(detail.payload?.parts) ? detail.payload.parts : [];
      for (const part of parts) {
        if (!part.filename || !isLegalDocumentFilename(part.filename)) continue;
        const classified = classifyLegalDocument(part.filename);
        const threadId = detail.threadId ?? msg.threadId ?? msg.id;
        docs.push({
          sourceKind: "gmail",
          sourceLabel: this.label,
          sourceUri: `gmail://${threadId}/${msg.id}/${encodeURIComponent(part.filename)}`,
          filename: part.filename,
          category: classified.category,
          inferredKind: classified.inferredKind,
          inferredStatus: classified.inferredStatus,
          modifiedAt,
          webUrl: `https://mail.google.com/mail/u/0/#inbox/${threadId}`,
          metadata: { threadId, messageId: msg.id, subject },
        });
      }
    }
    return docs;
  }
}

export interface IndexLegalDocumentsOptions extends DbOption {
  /** When set, idempotently syncs discovered contract docs into this engagement's contracts table. */
  engagementId?: string;
  now?: string;
}

export interface IndexLegalDocumentsResult {
  documents: IndexedLegalDocument[];
  errors: Array<{ sourceLabel: string; message: string }>;
  syncedContracts: StoredContract[];
}

/**
 * Runs all configured read-only legal document sources, deduplicates across
 * machines/sources, and optionally links discovered contracts into SQLite.
 */
export async function indexLegalDocuments(
  sources: readonly LegalDocSource[],
  options: IndexLegalDocumentsOptions = {},
): Promise<IndexLegalDocumentsResult> {
  const allDocs: IndexedLegalDocument[] = [];
  const errors: Array<{ sourceLabel: string; message: string }> = [];
  const seenKeys = new Set<string>();

  for (const source of sources) {
    try {
      const docs = await source.listDocuments();
      for (const doc of docs) {
        const dedupeKey = doc.contentHash ? `hash:${doc.contentHash}` : `uri:${doc.sourceUri}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        allDocs.push(doc);
      }
    } catch (err) {
      errors.push({
        sourceLabel: source.label,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const syncedContracts: StoredContract[] = [];
  if (options.engagementId) {
    const existing = listContracts({ engagementId: options.engagementId }, options);
    const bySourcePath = new Map<string, StoredContract>();
    const bySignedPath = new Map<string, StoredContract>();
    for (const c of existing) {
      if (c.sourceMdPath) bySourcePath.set(c.sourceMdPath, c);
      if (c.signedPdfPath) bySignedPath.set(c.signedPdfPath, c);
    }

    for (const doc of allDocs) {
      if (doc.category === "invoice_pdf" || doc.category === "other") continue;
      const existingMatch = bySourcePath.get(doc.sourceUri) ?? bySignedPath.get(doc.sourceUri);
      if (existingMatch) {
        const updated = updateContract(
          existingMatch.id,
          {
            sourceMd: doc.markdownContent ?? existingMatch.sourceMd,
            status: doc.inferredStatus === "signed" ? "signed" : existingMatch.status,
            signedPdfPath: doc.category === "signed_pdf" ? doc.sourceUri : existingMatch.signedPdfPath,
          },
          options,
        );
        if (updated) syncedContracts.push(updated);
      } else {
        const created = createContract(
          {
            engagementId: options.engagementId,
            kind: doc.inferredKind,
            status: doc.inferredStatus,
            title: doc.filename.replace(/\.(md|markdown|pdf)$/i, ""),
            sourceMdPath: doc.category === "draft_md" ? doc.sourceUri : null,
            sourceMd: doc.markdownContent ?? null,
            signedPdfPath: doc.category === "signed_pdf" ? doc.sourceUri : null,
            signedAt: doc.inferredStatus === "signed" ? (doc.modifiedAt ?? options.now ?? new Date().toISOString()) : null,
          },
          options,
        );
        syncedContracts.push(created);
      }
    }
  }

  return { documents: allDocs, errors, syncedContracts };
}
