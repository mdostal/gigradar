import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readResumeAttachment } from "../../submit/adapter.js";
import type { Config, ResumeRecord } from "../../types.js";
import { renderResumePdf } from "../resume-render.js";
import { saveResume } from "../resume-store.js";
import {
  buildCleanResumeFileName,
  createResumeFileResolver,
  extensionForMediaType,
  isEncryptedResumeFile,
  materializeResumeTempFile,
} from "../resume-temp-file.js";

let tmpDataDir: string;
let tmpKeyDir: string;
let tmpPlainDir: string;

beforeEach(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-temp-data-"));
  tmpKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-temp-key-"));
  tmpPlainDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-temp-plain-"));
  process.env.XDG_DATA_HOME = tmpDataDir;
  process.env.XDG_CONFIG_HOME = tmpKeyDir;
});

afterEach(() => {
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  fs.rmSync(tmpKeyDir, { recursive: true, force: true });
  fs.rmSync(tmpPlainDir, { recursive: true, force: true });
  delete process.env.XDG_DATA_HOME;
  delete process.env.XDG_CONFIG_HOME;
});

const SAMPLE_PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
const SAMPLE_DOCX = Buffer.from("PK\x03\x04fake-docx-payload", "binary");

describe("buildCleanResumeFileName & extensionForMediaType", () => {
  it("maps standard resume media types to clean extensions and never returns .enc", () => {
    expect(extensionForMediaType("application/pdf")).toBe(".pdf");
    expect(extensionForMediaType("application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(".docx");
    expect(extensionForMediaType("application/octet-stream", "/tmp/foo.enc")).toBe(".pdf");
    expect(extensionForMediaType("application/octet-stream", "/tmp/foo.docx")).toBe(".docx");
  });

  it("derives natural upload filenames without gigradar- prefix or .enc suffix", () => {
    expect(buildCleanResumeFileName({ applicantName: "Alex Rivera", label: "Platform Engineering", mediaType: "application/pdf" }))
      .toBe("Alex-Rivera-Platform-Engineering-Resume.pdf");
    expect(buildCleanResumeFileName({ applicantName: "Alex Rivera", label: "Alex Rivera CV", mediaType: "application/pdf" }))
      .toBe("Alex-Rivera-CV.pdf");
    expect(buildCleanResumeFileName({ applicantName: null, label: "gigradar-staff-resume.enc", mediaType: "application/pdf" }))
      .toBe("staff-resume.pdf");
    expect(buildCleanResumeFileName({ applicantName: "Avery Quinn", label: "0123456789abcdef0123456789abcdef", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }))
      .toBe("Avery-Quinn-Resume.docx");
  });
});

describe("materializeResumeTempFile & createResumeFileResolver", () => {
  it("decrypts an encrypted .enc resume into a 0700/0600 temp file with a clean filename and cleans up on dispose", () => {
    const saved = saveResume(SAMPLE_PDF, "application/pdf", "staff-eng");
    expect(saved.path.endsWith(".enc")).toBe(true);
    expect(isEncryptedResumeFile(saved.path)).toBe(true);

    const materialized = materializeResumeTempFile(saved.path, {
      applicantName: "Alex Rivera",
      label: "Staff Engineer",
    });

    try {
      expect(materialized.decrypted).toBe(true);
      expect(materialized.tempDir).toBeTruthy();
      expect(path.basename(materialized.path)).toBe("Alex-Rivera-Staff-Engineer-Resume.pdf");
      expect(materialized.path).not.toMatch(/\.enc$/i);
      expect(materialized.path.toLowerCase()).not.toContain("gigradar");
      expect(Buffer.compare(fs.readFileSync(materialized.path), SAMPLE_PDF)).toBe(0);

      const dirMode = fs.statSync(materialized.tempDir!).mode & 0o777;
      const fileMode = fs.statSync(materialized.path).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    } finally {
      materialized.dispose();
    }

    expect(fs.existsSync(materialized.path)).toBe(false);
    expect(fs.existsSync(materialized.tempDir!)).toBe(false);
    // dispose is idempotent
    expect(() => materialized.dispose()).not.toThrow();
  });

  it("preserves .docx extension when decrypting a DOCX resume", () => {
    const saved = saveResume(SAMPLE_DOCX, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "exec-cv");
    const materialized = materializeResumeTempFile(saved.path, { applicantName: "Jordan Lee", label: "Executive CV" });
    try {
      expect(path.basename(materialized.path)).toBe("Jordan-Lee-Executive-CV.docx");
      expect(Buffer.compare(fs.readFileSync(materialized.path), SAMPLE_DOCX)).toBe(0);
    } finally {
      materialized.dispose();
    }
  });

  it("passes plaintext resume files through unchanged", () => {
    const plainPath = path.join(tmpPlainDir, "Alex-Rivera-Resume.pdf");
    fs.writeFileSync(plainPath, SAMPLE_PDF);
    expect(isEncryptedResumeFile(plainPath)).toBe(false);

    const materialized = materializeResumeTempFile(plainPath, { applicantName: "Alex Rivera" });
    expect(materialized.decrypted).toBe(false);
    expect(materialized.path).toBe(plainPath);
    materialized.dispose();
    expect(fs.existsSync(plainPath)).toBe(true);
  });

  it("createResumeFileResolver resolves .enc paths using config metadata, caches within lifecycle, and disposes cleanly", () => {
    const saved = saveResume(SAMPLE_PDF, "application/pdf", "cto-resume");
    const config = {
      profile: { name: "Samira Patel" },
      applyProfile: {
        resumes: [{ id: "cto-resume", label: "Fractional CTO", path: saved.path, isDefault: true, createdAt: "2026-01-01T00:00:00Z" }],
      },
    } as unknown as Config;

    const resolver = createResumeFileResolver({ getConfig: () => config });
    const first = resolver.resolveFile(saved.path);
    const second = resolver.resolveFile(saved.path);

    expect(first).toBe(second);
    expect(path.basename(first)).toBe("Samira-Patel-Fractional-CTO-Resume.pdf");
    expect(Buffer.compare(fs.readFileSync(first), SAMPLE_PDF)).toBe(0);

    resolver.dispose();
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(path.dirname(first))).toBe(false);
  });
});

describe("clean filenames & neutral PDF metadata", () => {
  it("readResumeAttachment uses a clean filename without a gigradar- prefix", () => {
    const saved = saveResume(SAMPLE_PDF, "application/pdf", "ai-lead");
    const record: ResumeRecord = {
      id: "ai-lead",
      label: "AI Lead",
      path: saved.path,
      uploadedAt: "2026-01-01T00:00:00Z",
    };
    const attachment = readResumeAttachment(record, "Morgan Chen");
    expect(attachment).toBeDefined();
    expect(attachment.fileName).toBe("Morgan-Chen-AI-Lead-Resume.pdf");
    expect(attachment.fileName.toLowerCase()).not.toContain("gigradar");
    expect(attachment.fileName).not.toMatch(/\.enc$/i);
    expect(Buffer.compare(attachment.data, SAMPLE_PDF)).toBe(0);
  });

  it("renderResumePdf omits tool-identifying /Producer (gigradar) metadata", () => {
    const pdf = renderResumePdf({
      name: { text: "Alex Rivera", citations: [] },
      header: [{ text: "Staff Engineer | alex@example.com", citations: [] }],
      sections: [
        {
          title: "Experience",
          entries: [
            {
              title: { text: "Northwind — Staff Engineer", citations: [] },
              lines: [{ text: "2022–Present", citations: [] }],
              bullets: [{ text: "Led platform migration.", citations: [] }],
            },
          ],
        },
      ],
    });
    const text = pdf.toString("latin1");
    expect(text).toContain("%PDF-1.4");
    expect(text.toLowerCase()).not.toContain("gigradar");
    expect(text).not.toMatch(/\/Producer\s*\(/i);
  });
});
