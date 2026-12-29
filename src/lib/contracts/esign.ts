// E-Sign provider interface, self-hosted DocuSeal adapter, manual signed-PDF
// upload fallback, and status/webhook sync (PANT-2595).
//
// Secret boundary: API keys are passed in at construction time and never
// logged, returned in results, or included in thrown error messages.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { requireContractSending } from "../outreach/contracts.js";
import { getDefaultDbPath } from "../store/path.js";
import type { DbOption } from "../store/gigs.js";
import {
  getContract,
  getEngagement,
  updateContract,
  type ContractStatus,
  type StoredContract,
} from "../store/engagements.js";
import { compileContractMarkdownOrThrow } from "./bracket-compiler.js";
import { renderContractPdf } from "./pdf-renderer.js";

export type ESignEnvelopeState = "sent" | "viewed" | "signed" | "declined" | "expired";

export interface ESignSigner {
  name: string;
  email: string;
  role?: string;
}

export interface SendForSignatureRequest {
  contractId: string;
  title: string;
  pdfBuffer: Buffer;
  pdfFilename: string;
  signers: ESignSigner[];
  message?: string;
  metadata?: Record<string, string>;
}

export interface ESignEnvelope {
  provider: string;
  envelopeId: string;
  status: ESignEnvelopeState;
  signingUrl?: string;
  sentAt: string;
}

export interface ESignEnvelopeStatus {
  provider: string;
  envelopeId: string;
  status: ESignEnvelopeState;
  viewedAt?: string;
  signedAt?: string;
  signedPdfUrl?: string;
}

export interface ESignProvider {
  readonly name: string;
  sendForSignature(request: SendForSignatureRequest): Promise<ESignEnvelope>;
  getStatus(envelopeId: string): Promise<ESignEnvelopeStatus>;
  downloadSignedPdf?(envelopeId: string): Promise<Buffer | null>;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface DocuSealOptions {
  /** Base URL of the self-hosted DocuSeal instance (e.g. https://sign.example.com). */
  baseUrl: string;
  /** DocuSeal X-Auth-Token API key (resolved from env/Portunus, never logged). */
  apiKey: string;
  /** Optional custom fetch implementation for testing. */
  fetch?: FetchLike;
}

function normalizeDocuSealStatus(raw: unknown): ESignEnvelopeState {
  const s = typeof raw === "string" ? raw.toLowerCase().trim() : "";
  if (s === "completed" || s === "signed") return "signed";
  if (s === "opened" || s === "viewed") return "viewed";
  if (s === "declined" || s === "rejected") return "declined";
  if (s === "expired") return "expired";
  return "sent";
}

function slugifySegment(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "contract";
}

export function defaultContractsArchiveDir(): string {
  return join(dirname(getDefaultDbPath()), "contracts");
}

export function archiveSignedPdf(
  engagementSlug: string,
  contractSlug: string,
  pdfBuffer: Buffer,
  archiveDir: string = defaultContractsArchiveDir(),
): string {
  const dir = join(archiveDir, slugifySegment(engagementSlug));
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${slugifySegment(contractSlug)}-SIGNED.pdf`);
  writeFileSync(filePath, pdfBuffer);
  return filePath;
}

/**
 * Self-hosted DocuSeal e-sign adapter.
 * Uses DocuSeal's REST API (`POST /api/submissions/pdf`, `GET /api/submissions/:id`).
 */
export class DocuSealESignProvider implements ESignProvider {
  readonly name = "docuseal";
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: DocuSealOptions) {
    const trimmed = options.baseUrl.trim().replace(/\/+$/, "");
    if (!trimmed) {
      throw new Error("DocuSeal baseUrl is required");
    }
    if (!options.apiKey || !options.apiKey.trim()) {
      throw new Error("DocuSeal apiKey is required");
    }
    this.baseUrl = trimmed;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private headers(): Record<string, string> {
    return {
      "X-Auth-Token": this.apiKey,
      "Content-Type": "application/json",
      Accept: "application/json",
    };
  }

  async sendForSignature(request: SendForSignatureRequest): Promise<ESignEnvelope> {
    if (request.signers.length === 0) {
      throw new Error("At least one signer is required to send a contract for signature");
    }
    requireContractSending();
    const payload = {
      name: request.title,
      send_email: true,
      message: request.message ? { body: request.message } : undefined,
      documents: [
        {
          name: request.pdfFilename,
          file: request.pdfBuffer.toString("base64"),
        },
      ],
      submitters: request.signers.map((signer, index) => ({
        name: signer.name,
        email: signer.email,
        role: signer.role ?? (index === 0 ? "Client" : `Signer ${index + 1}`),
      })),
    };

    const res = await this.fetchImpl(`${this.baseUrl}/api/submissions/pdf`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      throw new Error(`DocuSeal sendForSignature failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const envelopeId = String(data.id ?? data.submission_id ?? "");
    if (!envelopeId) {
      throw new Error("DocuSeal response missing submission id");
    }
    const submitters = Array.isArray(data.submitters) ? (data.submitters as Array<Record<string, unknown>>) : [];
    const signingUrl =
      typeof data.embed_src === "string"
        ? data.embed_src
        : typeof submitters[0]?.embed_src === "string"
          ? String(submitters[0].embed_src)
          : undefined;

    return {
      provider: this.name,
      envelopeId,
      status: normalizeDocuSealStatus(data.status),
      signingUrl,
      sentAt: typeof data.created_at === "string" ? data.created_at : new Date().toISOString(),
    };
  }

  async getStatus(envelopeId: string): Promise<ESignEnvelopeStatus> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/submissions/${encodeURIComponent(envelopeId)}`, {
      method: "GET",
      headers: this.headers(),
    });
    if (!res.ok) {
      throw new Error(`DocuSeal getStatus failed with HTTP ${res.status}`);
    }
    const data = (await res.json()) as Record<string, unknown>;
    const docs = Array.isArray(data.documents) ? (data.documents as Array<Record<string, unknown>>) : [];
    const signedPdfUrl =
      typeof data.combined_document_url === "string"
        ? data.combined_document_url
        : typeof docs[0]?.url === "string"
          ? String(docs[0].url)
          : undefined;

    return {
      provider: this.name,
      envelopeId,
      status: normalizeDocuSealStatus(data.status),
      viewedAt: typeof data.opened_at === "string" ? data.opened_at : undefined,
      signedAt: typeof data.completed_at === "string" ? data.completed_at : undefined,
      signedPdfUrl,
    };
  }

  async downloadSignedPdf(envelopeId: string): Promise<Buffer | null> {
    const status = await this.getStatus(envelopeId);
    if (!status.signedPdfUrl) return null;
    const res = await this.fetchImpl(status.signedPdfUrl, {
      method: "GET",
      headers: { "X-Auth-Token": this.apiKey },
    });
    if (!res.ok) {
      throw new Error(`DocuSeal downloadSignedPdf failed with HTTP ${res.status}`);
    }
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}

/**
 * Manual e-sign fallback: marks a contract as sent offline and supports
 * uploading/archiving an externally signed PDF.
 */
export class ManualESignProvider implements ESignProvider {
  readonly name = "manual";
  private readonly envelopes = new Map<string, ESignEnvelopeStatus>();

  async sendForSignature(_request: SendForSignatureRequest): Promise<ESignEnvelope> {
    const envelopeId = `manual:${randomUUID()}`;
    const sentAt = new Date().toISOString();
    this.envelopes.set(envelopeId, {
      provider: this.name,
      envelopeId,
      status: "sent",
    });
    return {
      provider: this.name,
      envelopeId,
      status: "sent",
      sentAt,
    };
  }

  async getStatus(envelopeId: string): Promise<ESignEnvelopeStatus> {
    const existing = this.envelopes.get(envelopeId);
    if (existing) return existing;
    return {
      provider: this.name,
      envelopeId,
      status: "sent",
    };
  }
}

export interface SendContractOptions extends DbOption {
  signers: ESignSigner[];
  message?: string;
  /** Optional output directory if the contract PDF needs to be rendered first. */
  outputDir?: string;
  now?: string;
}

export interface SendContractResult {
  contract: StoredContract;
  envelope: ESignEnvelope;
}

/**
 * Compiles/renders a contract PDF if needed (refusing unresolved brackets),
 * dispatches it through the given ESignProvider, and updates the contract row.
 */
export async function sendContractForSignature(
  contractId: string,
  provider: ESignProvider,
  options: SendContractOptions,
): Promise<SendContractResult> {
  const contract = getContract(contractId, options);
  if (!contract) {
    throw new Error(`Contract not found: ${contractId}`);
  }
  const engagement = getEngagement(contract.engagementId, options);
  if (!engagement) {
    throw new Error(`Engagement not found: ${contract.engagementId}`);
  }

  // The manual provider sends nothing itself.
  if (!(provider instanceof ManualESignProvider)) requireContractSending();

  let pdfPath = contract.renderedPdfPath;
  let pdfBuffer: Buffer;

  if (pdfPath) {
    pdfBuffer = readFileSync(pdfPath);
  } else if (contract.sourceMd) {
    const compiled = compileContractMarkdownOrThrow(contract.sourceMd, { values: contract.brackets });
    const outDir = options.outputDir ?? join(defaultContractsArchiveDir(), slugifySegment(engagement.clientName));
    mkdirSync(outDir, { recursive: true });
    pdfPath = join(outDir, `${slugifySegment(contract.title)}-v${contract.version}.pdf`);
    const rendered = await renderContractPdf(compiled.markdown, {
      title: contract.title,
      version: contract.version,
    });
    pdfBuffer = rendered.pdfBuffer;
    writeFileSync(pdfPath, pdfBuffer);
  } else {
    throw new Error(`Contract ${contractId} has neither a rendered PDF nor source Markdown`);
  }

  const envelope = await provider.sendForSignature({
    contractId: contract.id,
    title: contract.title,
    pdfBuffer,
    pdfFilename: `${slugifySegment(contract.title)}-v${contract.version}.pdf`,
    signers: options.signers,
    message: options.message,
    metadata: {
      contractId: contract.id,
      engagementId: contract.engagementId,
    },
  });

  const updated = updateContract(
    contract.id,
    {
      status: envelope.status === "signed" ? "signed" : envelope.status === "viewed" ? "viewed" : "sent",
      renderedPdfPath: pdfPath,
      esignProvider: provider.name,
      esignEnvelopeId: envelope.envelopeId,
    },
    options,
  );
  if (!updated) {
    throw new Error(`Failed to update contract: ${contract.id}`);
  }

  return { contract: updated, envelope };
}

export interface UploadSignedPdfOptions extends DbOption {
  archiveDir?: string;
  signedAt?: string;
  now?: string;
}

/**
 * Manual signed-PDF upload fallback: archives the executed PDF and marks
 * the contract as signed.
 */
export function recordManualSignedPdf(
  contractId: string,
  pdfBuffer: Buffer,
  options: UploadSignedPdfOptions = {},
): StoredContract {
  const contract = getContract(contractId, options);
  if (!contract) {
    throw new Error(`Contract not found: ${contractId}`);
  }
  const engagement = getEngagement(contract.engagementId, options);
  const engagementSlug = engagement ? engagement.clientName : contract.engagementId;
  const archivedPath = archiveSignedPdf(
    engagementSlug,
    `${contract.title}-v${contract.version}`,
    pdfBuffer,
    options.archiveDir,
  );
  const signedAt = options.signedAt ?? options.now ?? new Date().toISOString();

  const updated = updateContract(
    contract.id,
    {
      status: "signed",
      signedPdfPath: archivedPath,
      esignProvider: contract.esignProvider ?? "manual",
      signedAt,
    },
    options,
  );
  if (!updated) {
    throw new Error(`Failed to update contract: ${contract.id}`);
  }
  return updated;
}

export interface SyncSignatureOptions extends DbOption {
  archiveDir?: string;
  now?: string;
}

export interface SyncSignatureResult {
  contract: StoredContract;
  envelopeStatus: ESignEnvelopeStatus;
  archivedSignedPdfPath?: string;
}

function mapEnvelopeToContractStatus(state: ESignEnvelopeState, current: ContractStatus): ContractStatus {
  if (state === "signed") return "signed";
  if (state === "viewed") return current === "signed" ? "signed" : "viewed";
  if (state === "sent") return current === "signed" || current === "viewed" ? current : "sent";
  return current;
}

/**
 * Polls the ESignProvider for a contract's envelope status, updates
 * `contracts.status`, and archives the signed PDF when completed.
 */
export async function syncContractSignatureStatus(
  contractId: string,
  provider: ESignProvider,
  options: SyncSignatureOptions = {},
): Promise<SyncSignatureResult> {
  const contract = getContract(contractId, options);
  if (!contract) {
    throw new Error(`Contract not found: ${contractId}`);
  }
  if (!contract.esignEnvelopeId) {
    throw new Error(`Contract ${contractId} has no e-sign envelope id`);
  }

  const envelopeStatus = await provider.getStatus(contract.esignEnvelopeId);
  const nextStatus = mapEnvelopeToContractStatus(envelopeStatus.status, contract.status);

  let archivedSignedPdfPath: string | undefined;
  if (nextStatus === "signed" && !contract.signedPdfPath && provider.downloadSignedPdf) {
    const pdfBuffer = await provider.downloadSignedPdf(contract.esignEnvelopeId);
    if (pdfBuffer) {
      const engagement = getEngagement(contract.engagementId, options);
      const engagementSlug = engagement ? engagement.clientName : contract.engagementId;
      archivedSignedPdfPath = archiveSignedPdf(
        engagementSlug,
        `${contract.title}-v${contract.version}`,
        pdfBuffer,
        options.archiveDir,
      );
    }
  }

  const updated = updateContract(
    contract.id,
    {
      status: nextStatus,
      signedPdfPath: archivedSignedPdfPath ?? contract.signedPdfPath,
      signedAt: nextStatus === "signed" ? (envelopeStatus.signedAt ?? contract.signedAt ?? options.now ?? new Date().toISOString()) : contract.signedAt,
    },
    options,
  );
  if (!updated) {
    throw new Error(`Failed to update contract: ${contract.id}`);
  }

  return { contract: updated, envelopeStatus, archivedSignedPdfPath };
}
