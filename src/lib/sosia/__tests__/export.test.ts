// Tests for `gigradar export --for-sosia DIR` (PANT-4746).
// Uses made-up people and data only; never touches any real store.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveResume } from "../../documents/resume-store.js";
import { addCareerEvidence, linkCareerNodes, upsertCareerNode } from "../../store/career-graph.js";
import { openIsolatedDb } from "../../store/db.js";
import { upsertEpisode } from "../../store/episodes.js";
import { saveTailoredResume } from "../../store/tailored-resumes.js";
import { exportForSosia, type ExportProfile, type ManifestDoc } from "../export.js";
import { runExportCli } from "../export-cli.js";

/** Builds a minimal valid single-page PDF containing `text` in a Tj operator. */
function minimalPdf(text: string): Buffer {
  const escaped = text.replace(/([\\()])/g, "\\$1");
  const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}endstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function sha256(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

describe("exportForSosia (PANT-4746)", () => {
  let tmpRoot: string;
  let prevXdgData: string | undefined;
  let prevXdgConfig: string | undefined;
  let db: DatabaseSync;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-sosia-export-"));
    prevXdgData = process.env.XDG_DATA_HOME;
    prevXdgConfig = process.env.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = path.join(tmpRoot, "xdg-data");
    process.env.XDG_CONFIG_HOME = path.join(tmpRoot, "xdg-config");
    db = openIsolatedDb(":memory:");
  });

  afterEach(() => {
    db.close();
    if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdgData;
    if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdgConfig;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function seedMadeUpStore() {
    const basePdf = minimalPdf("Maren Solberg led kiln automation at Northwind Ceramics from 2020 to 2023.");
    const savedBase = saveResume(basePdf, "application/pdf", "base-maren");
    const tailoredPdf = minimalPdf("Maren Solberg tailored resume for Northwind Ceramics kiln automation.");

    saveTailoredResume(
      {
        gigKey: "demo:kiln-lead",
        template: "classic",
        status: "ready",
        markdown: "# Maren Solberg",
        pdf: tailoredPdf,
        citations: [],
        grounding: { ok: true, grounded: 1, ungrounded: 0, skipped: 0, items: [], problems: [] },
        requirements: { direct: ["Kiln Control"], crossKnowledge: [], unknown: [] },
      },
      { db },
    );

    const employer = upsertCareerNode({ kind: "employer", name: "Northwind Ceramics", confirmationState: "owner_confirmed" }, { db });
    const role = upsertCareerNode(
      { kind: "role", name: "Lead Kiln Engineer", validFrom: "2020", validTo: "2023", confirmationState: "owner_confirmed" },
      { db },
    );
    linkCareerNodes({ fromId: role.id, toId: employer.id, relation: "role_at" }, { db });
    addCareerEvidence(
      { nodeId: role.id },
      {
        sourceKind: "document",
        source: savedBase.path,
        passage: "Maren Solberg led kiln automation at Northwind Ceramics from 2020 to 2023.",
        ownerConfirmed: true,
      },
      { db },
    );

    const skill = upsertCareerNode({ kind: "skill", name: "Thermal Control", confirmationState: "proposed" }, { db });
    linkCareerNodes({ fromId: skill.id, toId: role.id, relation: "practiced_in" }, { db });
    addCareerEvidence(
      { nodeId: skill.id },
      {
        sourceKind: "document",
        source: savedBase.path,
        passage: "kiln automation at Northwind Ceramics",
      },
      { db },
    );

    const cert = upsertCareerNode(
      {
        kind: "certification",
        name: "Certified Kiln Operator",
        validFrom: "2021-06",
        attributes: { issuer: "Nordic Guild", credentialId: "NG-402" },
        confirmationState: "owner_confirmed",
      },
      { db },
    );
    linkCareerNodes({ fromId: cert.id, toId: skill.id, relation: "related_to" }, { db });
    addCareerEvidence(
      { nodeId: cert.id },
      { sourceKind: "owner", source: "interview", passage: "Earned Certified Kiln Operator from Nordic Guild in 2021." },
      { db },
    );

    upsertEpisode(
      {
        source: "circleback",
        externalId: "kiln-sync-1",
        occurredAt: "2026-03-10T14:00:00.000Z",
        title: "Kiln architecture review",
        participants: [{ name: "Maren Solberg", owner: true }],
        body: "Discussed kiln automation.",
        metadata: {
          transcript: [
            { speaker: "Maren Solberg", text: "We automated the kiln firing curve with Thermal Control." },
            { speaker: "Soren Lind", text: "How much fuel did that save?" },
          ],
        },
      },
      { db },
    );

    const rawConfig = {
      applyProfile: {
        resumes: [
          {
            id: savedBase.id,
            label: "Maren Solberg Resume.pdf",
            path: savedBase.path,
            uploadedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    };

    return { basePdf, tailoredPdf, savedBase, rawConfig };
  }

  it("exports encrypted resume, tailored copy with copyOf, profile, and transcript with 0700/0600 modes", () => {
    const { basePdf, tailoredPdf, rawConfig } = seedMadeUpStore();
    const outDir = path.join(tmpRoot, "export-out");

    const counts = exportForSosia(outDir, { db, rawConfig, now: "2026-12-31T10:00:00.000Z" });
    expect(counts).toMatchObject({
      parts: 1,
      files: 2,
      resumes: 1,
      tailored: 1,
      originals: 0,
      roles: 1,
      items: 3, // employer, skill, certification
      recordings: 1,
      excluded: 0,
      dryRun: false,
    });

    // Modes: 0700 for directories, 0600 for files
    expect(fs.statSync(outDir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(outDir, "files")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(outDir, "recordings")).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(outDir, "manifest.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(outDir, "profile.json")).mode & 0o777).toBe(0o600);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8")) as ManifestDoc;
    expect(manifest.format).toBe(1);
    expect(manifest.writtenAt).toBe("2026-12-31T10:00:00.000Z");
    expect(manifest.files).toHaveLength(2);
    expect(manifest.recordings).toEqual(["circleback-kiln-sync-1"]);

    const baseHash = sha256(basePdf);
    const tailoredHash = sha256(tailoredPdf);
    const baseEntry = manifest.files.find((f) => f.hash === baseHash);
    const tailoredEntry = manifest.files.find((f) => f.hash === tailoredHash);
    expect(baseEntry).toMatchObject({ hash: baseHash, name: "Maren Solberg Resume.pdf", kind: "resume" });
    expect(baseEntry?.copyOf).toBeUndefined();
    expect(tailoredEntry).toMatchObject({ hash: tailoredHash, kind: "resume", copyOf: baseHash });

    // Decrypted bytes match original bytes
    expect(fs.readFileSync(path.join(outDir, "files", baseHash))).toEqual(basePdf);
    expect(fs.readFileSync(path.join(outDir, "files", tailoredHash))).toEqual(tailoredPdf);

    // Profile roles and items
    const profile = JSON.parse(fs.readFileSync(path.join(outDir, "profile.json"), "utf8")) as ExportProfile;
    expect(profile.roles).toHaveLength(1);
    expect(profile.roles[0]).toMatchObject({
      employer: "Northwind Ceramics",
      title: "Lead Kiln Engineer",
      from: "2020",
      to: "2023",
      in: ["Maren Solberg Resume.pdf"],
      confirmed: true,
    });
    const certItem = profile.items.find((i) => i.kind === "certification");
    expect(certItem).toMatchObject({
      name: "Certified Kiln Operator",
      issuer: "Nordic Guild",
      credentialId: "NG-402",
      skills: ["Thermal Control"],
      in: [],
      confirmed: true,
    });
    const skillItem = profile.items.find((i) => i.kind === "skill");
    expect(skillItem).toMatchObject({
      name: "Thermal Control",
      usedIn: ["Lead Kiln Engineer"],
      in: ["Maren Solberg Resume.pdf"],
      confirmed: false,
    });
  });

  it("falls back to in: [] when a quotation is not found in the file", () => {
    const basePdf = minimalPdf("Maren Solberg worked at Northwind Ceramics.");
    const savedBase = saveResume(basePdf, "application/pdf", "base-mismatch");
    const skill = upsertCareerNode({ kind: "skill", name: "Glaze Chemistry" }, { db });
    addCareerEvidence(
      { nodeId: skill.id },
      { sourceKind: "document", source: savedBase.path, passage: "This quotation does not appear in the PDF at all." },
      { db },
    );

    const outDir = path.join(tmpRoot, "export-unverified");
    const counts = exportForSosia(outDir, {
      db,
      rawConfig: {
        applyProfile: {
          resumes: [{ id: savedBase.id, label: "resume.pdf", path: savedBase.path, uploadedAt: "2026-01-01T00:00:00.000Z" }],
        },
      },
    });
    expect(counts.unverifiedLinks).toBe(1);
    const profile = JSON.parse(fs.readFileSync(path.join(outDir, "profile.json"), "utf8")) as ExportProfile;
    expect(profile.items[0]?.in).toEqual([]);
  });

  it("leaves no manifest.json when an export breaks off halfway", () => {
    const { rawConfig } = seedMadeUpStore();
    const outDir = path.join(tmpRoot, "export-interrupted");

    expect(() =>
      exportForSosia(outDir, {
        db,
        rawConfig,
        beforeManifest: () => {
          throw new Error("simulated crash");
        },
      }),
    ).toThrow("simulated crash");

    expect(fs.existsSync(path.join(outDir, "profile.json"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "manifest.json"))).toBe(false);
  });

  it("writes nothing on dry-run and returns counts only", () => {
    const { rawConfig } = seedMadeUpStore();
    const outDir = path.join(tmpRoot, "export-dry-run");

    const counts = exportForSosia(outDir, { db, rawConfig, dryRun: true });
    expect(counts.dryRun).toBe(true);
    expect(counts.files).toBe(2);
    expect(counts.roles).toBe(1);
    expect(counts.recordings).toBe(1);
    expect(fs.existsSync(outDir)).toBe(false);
  });

  it("excludes private mail, private/other-person nodes, and sensitive categories", () => {
    upsertCareerNode({ kind: "skill", name: "Pottery", attributes: { private: true } }, { db });
    upsertCareerNode({ kind: "skill", name: "Weaving", attributes: { owner: false } }, { db });
    upsertCareerNode({ kind: "project", name: "Tax return 2025", summary: "IRS filing and 1040 forms" }, { db });
    upsertCareerNode({ kind: "skill", name: "Kiln Firing" }, { db });
    upsertEpisode(
      {
        source: "mail",
        externalId: "priv-mail-1",
        occurredAt: "2026-03-10T14:00:00.000Z",
        title: "Private mail",
        body: "Hello",
        metadata: { transcript: [{ speaker: "Maren", text: "Private mail body" }] },
      },
      { db },
    );

    const outDir = path.join(tmpRoot, "export-privacy");
    const counts = exportForSosia(outDir, { db, rawConfig: {} });
    expect(counts.items).toBe(1);
    expect(counts.recordings).toBe(0);
    expect(counts.excluded).toBe(4);
  });

  it("splits into DIR/1, DIR/2 when limits are exceeded", () => {
    const { rawConfig } = seedMadeUpStore();
    const outDir = path.join(tmpRoot, "export-split");

    const counts = exportForSosia(outDir, {
      db,
      rawConfig,
      now: "2026-12-31T10:00:00.000Z",
      limits: { maxFiles: 1 },
    });
    expect(counts.parts).toBeGreaterThanOrEqual(2);
    expect(fs.existsSync(path.join(outDir, "1", "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "2", "manifest.json"))).toBe(true);
    const m1 = JSON.parse(fs.readFileSync(path.join(outDir, "1", "manifest.json"), "utf8")) as ManifestDoc;
    const m2 = JSON.parse(fs.readFileSync(path.join(outDir, "2", "manifest.json"), "utf8")) as ManifestDoc;
    expect(m1.writtenAt).not.toBe(m2.writtenAt);
  });

  it("CLI prints counts only and errors never leak content", () => {
    const missing = runExportCli([]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toMatch(/^Export failed: missing_for_sosia_dir \(1\)/);

    const bad = runExportCli(["--unknown-flag"]);
    expect(bad.exitCode).toBe(2);
    expect(bad.stderr).toMatch(/^Export failed: invalid_arguments \(1\)/);
  });
});
