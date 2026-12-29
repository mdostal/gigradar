import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Setting up a fresh profile entirely from a thread (PANT-1558): the
// propose -> approve -> save loop, a resume arriving as an attachment, and
// the source tools. The LLM credential and extractProfile() are mocked, so
// nothing leaves the machine.
const mocks = vi.hoisted(() => ({
  credential: { value: undefined as undefined | { kind: "api-key"; provider: "anthropic"; value: string } },
  extractProfile: vi.fn(),
}));

vi.mock("../../lib/config/env-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/config/env-store.js")>()),
  resolveLlmCredential: () => mocks.credential.value,
}));
vi.mock("../../lib/profile-ingestion/extract.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/profile-ingestion/extract.js")>()),
  extractProfile: mocks.extractProfile,
}));

import { ConfigSchema } from "../../lib/config/schema.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { getResumeDir, loadResume } from "../../lib/documents/resume-store.js";
import { SOURCE_PRESETS } from "../../lib/sources/source-presets.js";
import { callTool, connectedClient, expectToolError, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const RESUME_TEXT = "Ada Lovelace. Fractional CTO. Built analytical engines. Secret sauce: TypeScript.";
let attachDir: string;

beforeEach(() => {
  mocks.credential.value = { kind: "api-key", provider: "anthropic", value: "test-key" };
  mocks.extractProfile.mockReset().mockResolvedValue({ roles: ["Fractional CTO", "Interim VP Engineering"], skills: ["TypeScript", "Team building"], warnings: [] });
  attachDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-t3-attachment-"));
});

afterEach(() => {
  fs.rmSync(attachDir, { recursive: true, force: true });
});

function attach(name: string, content: string | Buffer): string {
  const file = path.join(attachDir, name);
  fs.writeFileSync(file, content);
  return file;
}

function storedResumeFiles(): string[] {
  return fs.existsSync(getResumeDir()) ? fs.readdirSync(getResumeDir()).filter((f) => !f.startsWith(".")) : [];
}

describe("setting up a fresh profile from a thread", () => {
  it("proposes, saves, takes the resume, adds and toggles sources, and ends with a valid config", async () => {
    expect(readRawConfig()).toEqual({});
    const { profile, groups } = validConfigDoc() as { profile: Record<string, unknown>; groups: unknown[] };

    // 1. Profile and criteria: propose, the user approves, save the same arguments.
    // A section that doesn't exist yet comes back as one change holding all of it.
    const proposal = parseJsonResult(await callTool("propose_config_edit", { profile, groups }));
    expect(proposal).toMatchObject({ valid: true, changes: [{ path: "profile", after: profile }, { path: "groups", after: groups }] });
    expect(readRawConfig()).toEqual({});
    parseJsonResult(await callTool("save_config_section", { profile, groups }));
    expect(readRawConfig()).toMatchObject({ profile: { name: "Ada" }, sources: [] });

    // 2. The resume arrives as an attachment.
    const ingested = await callTool("ingest_resume", { path: attach("ada-resume.txt", RESUME_TEXT), email: "ada@example.test" });
    const result = parseJsonResult(ingested) as { resumeSaved: boolean; resume: { id: string; label: string }; extracted: { roles: string[] } };
    expect(result).toMatchObject({ resumeSaved: true, resume: { label: "ada-resume.txt" }, extracted: { roles: ["Fractional CTO", "Interim VP Engineering"] } });
    expect(mocks.extractProfile).toHaveBeenCalledWith({ resumeText: RESUME_TEXT }, mocks.credential.value);
    expect(JSON.stringify(ingested)).not.toContain("Analytical");
    expect(JSON.stringify(ingested)).not.toContain(getResumeDir());
    expect(parseJsonResult(await callTool("list_resumes"))).toEqual([{ id: result.resume.id, label: "ada-resume.txt", uploadedAt: expect.any(String) }]);
    expect(readRawConfig()).toMatchObject({ applyProfile: { email: "ada@example.test" } });

    // 3. Fold the extracted roles into the profile: propose, approve, save.
    const withRoles = { ...profile, roles: result.extracted.roles };
    expect(parseJsonResult(await callTool("propose_config_edit", { profile: withRoles }))).toMatchObject({
      valid: true, changes: [{ path: "profile.roles.1", after: "Interim VP Engineering" }],
    });
    parseJsonResult(await callTool("save_config_section", { profile: withRoles }));

    // 4. Sources: a preset, a custom page, one turned off.
    const preset = SOURCE_PRESETS[0]!;
    const added = parseJsonResult(await callTool("add_source", { presetId: preset.id })) as { id: string; enabled: boolean; next: string[] };
    expect(added).toMatchObject({ id: preset.id, enabled: true });
    parseJsonResult(await callTool("add_source", { sourceId: "acme-careers", url: "https://acme.example.test/careers", hint: "open roles" }));
    expect(parseJsonResult(await callTool("set_source_enabled", { sourceId: preset.id, enabled: false }))).toEqual({ id: preset.id, enabled: false });
    const sources = parseJsonResult(await callTool("list_sources")) as { id: string; enabled: boolean; settings: Record<string, unknown> }[];
    expect(sources.map((s) => [s.id, s.enabled])).toEqual([[preset.id, false], ["acme-careers", true]]);
    expect(sources[1]?.settings).toEqual({ url: "https://acme.example.test/careers", hint: "open roles" });

    // The finished document is a complete, valid config.
    expect(ConfigSchema.safeParse(readRawConfig()).success).toBe(true);
    expect(readRawConfig()).toMatchObject({ profile: { roles: ["Fractional CTO", "Interim VP Engineering"] } });
  });
});

describe("ingest_resume", () => {
  it("without an email stores nothing but still returns what it read", async () => {
    saveConfig(validConfigDoc());
    const result = parseJsonResult(await callTool("ingest_resume", { path: attach("cv.md", RESUME_TEXT) })) as Record<string, unknown>;
    expect(result).toMatchObject({ resumeSaved: false, resumeNotSavedReason: expect.stringContaining("email"), extracted: { skills: ["TypeScript", "Team building"] } });
    expect(storedResumeFiles()).toEqual([]);
    expect(readRawConfig().applyProfile).toBeUndefined();
  });

  it("without an LLM credential stores the PDF and says extraction was skipped", async () => {
    mocks.credential.value = undefined;
    saveConfig(validConfigDoc({ applyProfile: { email: "ada@example.test" } }));
    const pdf = Buffer.from("%PDF-1.7\n% fake but well-formed enough\n");
    const result = parseJsonResult(await callTool("ingest_resume", { path: attach("LinkedIn.PDF", pdf), label: "LinkedIn export" })) as {
      resumeSaved: boolean; resume: { id: string }; extracted?: unknown; extractionSkippedReason: string;
    };
    expect(result).toMatchObject({ resumeSaved: true, resume: { label: "LinkedIn export" }, extractionSkippedReason: expect.stringContaining("credential") });
    expect(result.extracted).toBeUndefined();
    expect(mocks.extractProfile).not.toHaveBeenCalled();
    const record = (readRawConfig().applyProfile as { resumes: { id: string; path: string }[] }).resumes[0]!;
    expect(record.id).toBe(result.resume.id);
    expect(loadResume(record.path)).toEqual({ mediaType: "application/pdf", data: pdf });
  });

  it("sends a PDF to extraction as a file and keeps the resume when extraction fails", async () => {
    mocks.extractProfile.mockRejectedValue(new Error("model overloaded"));
    saveConfig(validConfigDoc({ applyProfile: { email: "ada@example.test" } }));
    const pdf = Buffer.from("%PDF-1.4\nresume\n");
    const result = parseJsonResult(await callTool("ingest_resume", { path: attach("cv.pdf", pdf) }));
    expect(result).toMatchObject({ resumeSaved: true, extractionSkippedReason: expect.stringContaining("model overloaded") });
    expect(mocks.extractProfile).toHaveBeenCalledWith({ resumeFile: { data: pdf, mediaType: "application/pdf" } }, mocks.credential.value);
  });

  it("refuses a relative path, a missing file, a directory, an unsupported type and a fake PDF, storing nothing", async () => {
    saveConfig(validConfigDoc({ applyProfile: { email: "ada@example.test" } }));
    expect(expectToolError(await callTool("ingest_resume", { path: "cv.txt" }))).toContain("absolute");
    expect(expectToolError(await callTool("ingest_resume", { path: path.join(attachDir, "missing.txt") }))).toContain("no file");
    fs.mkdirSync(path.join(attachDir, "dir.pdf"));
    expect(expectToolError(await callTool("ingest_resume", { path: path.join(attachDir, "dir.pdf") }))).toContain("regular file");
    expect(expectToolError(await callTool("ingest_resume", { path: attach("cv.docx", "x") }))).toContain(".pdf");
    expect(expectToolError(await callTool("ingest_resume", { path: attach("cv.pdf", "not a pdf") }))).toContain("isn't a PDF");
    expect(expectToolError(await callTool("ingest_resume", { path: attach("empty.txt", "") }))).toContain("empty");
    expect(storedResumeFiles()).toEqual([]);
    expect(mocks.extractProfile).not.toHaveBeenCalled();
  });

  it("removes the stored file again when the config won't take the link", async () => {
    // No profile/groups yet: the applyProfile save fails validation.
    const result = parseJsonResult(await callTool("ingest_resume", { path: attach("cv.txt", RESUME_TEXT), email: "ada@example.test" }));
    expect(result).toMatchObject({ resumeSaved: false, resumeNotSavedReason: expect.any(String) });
    expect(storedResumeFiles()).toEqual([]);
  });
});

describe("remove_resume", () => {
  it("deletes the file and record, keeps the others, and refuses one the resume rules name", async () => {
    saveConfig(validConfigDoc({ applyProfile: { email: "ada@example.test" } }));
    const ids: string[] = [];
    for (const name of ["a.txt", "b.txt"]) {
      ids.push((parseJsonResult(await callTool("ingest_resume", { path: attach(name, `${name} resume`) })) as { resume: { id: string } }).resume.id);
    }
    expect(storedResumeFiles()).toHaveLength(2);
    parseJsonResult(await callTool("save_resume_rules", { resumeRules: [], defaultResumeId: ids[1] }));
    expect(expectToolError(await callTool("remove_resume", { resumeId: ids[1] }))).toContain("save_resume_rules");

    expect(parseJsonResult(await callTool("remove_resume", { resumeId: ids[0] }))).toEqual({ removed: true });
    expect((parseJsonResult(await callTool("list_resumes")) as { id: string }[]).map((r) => r.id)).toEqual([ids[1]]);
    expect(storedResumeFiles()).toHaveLength(1);
    expect(parseJsonResult(await callTool("remove_resume", { resumeId: ids[0] }))).toEqual({ removed: false });
  });
});

describe("add_source and set_source_enabled", () => {
  it("suffixes a taken id, lets a preset's url be replaced, and rejects bad input without writing", async () => {
    saveConfig(validConfigDoc({ sources: [{ id: "acme", enabled: true, settings: {} }] }));
    expect(parseJsonResult(await callTool("add_source", { sourceId: "acme", url: "https://acme.example.test/jobs" }))).toMatchObject({ id: "acme-2", kind: "custom-llm" });
    const ats = SOURCE_PRESETS.find((p) => p.id === "zoho-recruit")!;
    expect(parseJsonResult(await callTool("add_source", { presetId: ats.id, url: "https://acme.zohorecruit.com/jobs/Careers" }))).toMatchObject({
      id: ats.id, settings: { url: "https://acme.zohorecruit.com/jobs/Careers", hint: ats.settings.hint },
    });

    const before = JSON.stringify(readRawConfig());
    expect(expectToolError(await callTool("add_source", { presetId: "nope" }))).toContain("list_source_presets");
    expectToolError(await callTool("add_source", { presetId: ats.id, sourceId: "x" }));
    expectToolError(await callTool("add_source", { sourceId: "x" }));
    expectToolError(await callTool("add_source", { sourceId: "Not An Id", url: "https://x.example.test" }));
    expect(expectToolError(await callTool("set_source_enabled", { sourceId: "missing", enabled: true }))).toContain("list_sources");
    expect(JSON.stringify(readRawConfig())).toBe(before);

    parseJsonResult(await callTool("set_source_enabled", { sourceId: "acme", enabled: false }));
    expect(parseJsonResult(await callTool("set_source_enabled", { sourceId: "acme", enabled: false }))).toEqual({ id: "acme", enabled: false });
    expect((readRawConfig().sources as { id: string; enabled: boolean; settings: unknown }[])[0]).toEqual({ id: "acme", enabled: false, settings: {} });
  });

  it("defer to the submit policy instead of asking for a confirmation an unattended run cannot give", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      for (const name of ["add_source", "set_source_enabled"]) {
        const description = tools.find((t) => t.name === name)?.description ?? "";
        expect(description).toContain("submit policy");
        expect(description).not.toMatch(/confirm with the user/i);
      }
    } finally {
      await close();
    }
  });
});
