import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isEncryptedEnvelope } from "../security/vault.js";
import type { Config } from "../types.js";
import { loadResume } from "./resume-store.js";

const MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/msword": ".doc",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
};

const SAFE_EXTENSIONS = new Set(Object.values(MEDIA_TYPE_EXTENSIONS));
const UUID_OR_HASH = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{12,64})$/i;

export function extensionForMediaType(mediaType: string, fallbackPath?: string): string {
  const normalized = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  const mapped = MEDIA_TYPE_EXTENSIONS[normalized];
  if (mapped) return mapped;
  if (fallbackPath) {
    const ext = path.extname(fallbackPath).toLowerCase();
    if (ext && ext !== ".enc" && SAFE_EXTENSIONS.has(ext)) return ext;
  }
  return ".pdf";
}

function cleanSlugPart(value: string | null | undefined): string {
  if (!value) return "";
  const stripped = value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\.(?:enc|pdf|docx?|txt|md|rtf)$/i, "")
    .replace(/\bgigradar\b/gi, " ")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!stripped || UUID_OR_HASH.test(stripped)) return "";
  return stripped;
}

export interface CleanResumeFileNameOptions {
  applicantName?: string | null;
  label?: string | null;
  mediaType: string;
  fallbackPath?: string;
}

/**
 * Builds a clean, natural upload filename derived from the applicant name
 * and/or resume label (e.g. "Alex-Rivera-Resume.pdf"). Never emits a
 * tool-identifying prefix ("gigradar-") or ".enc" extension.
 */
export function buildCleanResumeFileName(opts: CleanResumeFileNameOptions): string {
  const ext = extensionForMediaType(opts.mediaType, opts.fallbackPath);
  const nameSlug = cleanSlugPart(opts.applicantName);
  const labelSlug = cleanSlugPart(opts.label);

  const parts: string[] = [];
  if (nameSlug) parts.push(nameSlug);
  if (labelSlug && labelSlug.toLowerCase() !== nameSlug.toLowerCase()) {
    // Avoid duplicating the applicant's name if the label already starts with it.
    const trimmedLabel = nameSlug && labelSlug.toLowerCase().startsWith(`${nameSlug.toLowerCase()}-`)
      ? labelSlug.slice(nameSlug.length + 1)
      : labelSlug;
    if (trimmedLabel) parts.push(trimmedLabel);
  }

  let stem = parts.join("-");
  if (!stem) {
    stem = "Resume";
  } else if (!/(?:^|-)(?:resume|cv)(?:$|-)/i.test(stem)) {
    stem = `${stem}-Resume`;
  }

  if (stem.length > 80) stem = stem.slice(0, 80).replace(/-+$/g, "") || "Resume";
  return `${stem}${ext}`;
}

/**
 * True when `filePath` is an encrypted resume file (either by `.enc` suffix
 * or by its on-disk vault envelope). Non-existent plaintext paths return false.
 */
export function isEncryptedResumeFile(filePath: string): boolean {
  if (/\.enc$/i.test(filePath)) return true;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const prefix = Buffer.alloc(16);
    const read = fs.readSync(fd, prefix, 0, prefix.length, 0);
    if (read === 0 || prefix[0] !== 0x7b /* '{' */) return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
  try {
    return isEncryptedEnvelope(fs.readFileSync(filePath, "utf8"));
  } catch {
    return false;
  }
}

export interface MaterializedResumeFile {
  /** Absolute path to a decrypted, upload-ready resume file (or original plaintext path). */
  path: string;
  /** Temporary directory created for decryption, if any. */
  tempDir?: string;
  /** True when decryption created a temporary file that must be disposed. */
  decrypted: boolean;
  /** Removes the temporary directory and decrypted file. Idempotent. */
  dispose(): void;
}

/**
 * Decrypts an encrypted `.enc` resume via `loadResume()` into a secure (0700)
 * temporary directory with a clean, natural `.pdf`/`.docx` filename.
 * Plaintext/non-encrypted paths are returned unchanged with a no-op `dispose()`.
 */
export function materializeResumeTempFile(
  filePath: string,
  opts: { applicantName?: string | null; label?: string | null } = {},
): MaterializedResumeFile {
  if (!isEncryptedResumeFile(filePath)) {
    return { path: filePath, decrypted: false, dispose: () => {} };
  }
  const loaded = loadResume(filePath);
  if (!loaded) {
    throw new Error(`resume-temp-file: encrypted resume file not found at "${filePath}"`);
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-upload-"));
  try {
    fs.chmodSync(tempDir, 0o700);
    const fileName = buildCleanResumeFileName({
      applicantName: opts.applicantName,
      label: opts.label,
      mediaType: loaded.mediaType,
      fallbackPath: filePath,
    });
    const outPath = path.join(tempDir, fileName);
    fs.writeFileSync(outPath, loaded.data, { mode: 0o600 });
    fs.chmodSync(outPath, 0o600);
    let disposed = false;
    return {
      path: outPath,
      tempDir,
      decrypted: true,
      dispose() {
        if (disposed) return;
        disposed = true;
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup.
        }
      },
    };
  } catch (err) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error when rethrowing original error.
    }
    throw err;
  }
}

export interface ResumeFileResolver {
  resolveFile(fileRef: string): string;
  dispose(): void;
}

/**
 * Creates a `resolveFile` callback for browser actuators (Playwright, T3 preview)
 * that transparently decrypts `.enc` resumes into clean temp files and tracks
 * them for deterministic cleanup via `dispose()`.
 */
export function createResumeFileResolver(opts: {
  getConfig?: () => Config | undefined;
  applicantName?: string | null;
} = {}): ResumeFileResolver {
  const entries = new Map<string, MaterializedResumeFile>();
  return {
    resolveFile(fileRef: string): string {
      const cached = entries.get(fileRef);
      if (cached && (!cached.decrypted || fs.existsSync(cached.path))) {
        return cached.path;
      }
      const config = opts.getConfig?.();
      const record = config?.applyProfile?.resumes?.find((r) => r.path === fileRef);
      const materialized = materializeResumeTempFile(fileRef, {
        applicantName: opts.applicantName ?? config?.profile?.name,
        label: record?.label,
      });
      if (materialized.decrypted) entries.set(fileRef, materialized);
      return materialized.path;
    },
    dispose(): void {
      for (const entry of entries.values()) entry.dispose();
      entries.clear();
    },
  };
}
