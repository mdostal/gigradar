// The base resume as a bullet pool (PANT-2816). Every person, company and
// figure here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { employerBullets, loadBaseResume, resumeBullets } from "../base-resume.js";
import { saveResume } from "../resume-store.js";

const NOW = "2026-12-01T00:00:00.000Z";
const RESUME = [
  "Ada Example",
  "Principal AI Engineer",
  "",
  "SUMMARY",
  "Engineer who has led platform work at Northwind Robotics and Contoso Health.",
  "",
  "EXPERIENCE",
  "Contoso Health — Principal AI Engineer, 2023 – Present",
  "• Designed the retrieval pipeline behind the clinical support assistant,",
  "  serving 40 hospitals.",
  "• Cut model serving cost by 60% with batched GPU inference.",
  "- Led a team of six engineers across two time zones.",
  "Northwind Robotics",
  "Staff Engineer, 2019 – 2023",
  "• Led the Kafka migration for the fleet telemetry platform.",
  "• Built the alerting service that cut alert latency from 40s to 3s.",
  "",
  "SKILLS",
  "• Python, TypeScript, Kafka",
].join("\n");

describe("resumeBullets", () => {
  it("reads every bullet marker and joins a wrapped line into its bullet", () => {
    const bullets = resumeBullets(RESUME).map(({ text }) => text);
    expect(bullets).toEqual([
      "Designed the retrieval pipeline behind the clinical support assistant, serving 40 hospitals.",
      "Cut model serving cost by 60% with batched GPU inference.",
      "Led a team of six engineers across two time zones.",
      "Led the Kafka migration for the fleet telemetry platform.",
      "Built the alerting service that cut alert latency from 40s to 3s.",
      "Python, TypeScript, Kafka",
    ]);
  });
});

describe("employerBullets", () => {
  const employers = ["Contoso Health", "Northwind Robotics"];
  it("takes the bullets under an employer up to the next employer or section", () => {
    expect(employerBullets(RESUME, "Contoso Health", employers)).toEqual([
      "Designed the retrieval pipeline behind the clinical support assistant, serving 40 hospitals.",
      "Cut model serving cost by 60% with batched GPU inference.",
      "Led a team of six engineers across two time zones.",
    ]);
    expect(employerBullets(RESUME, "Northwind Robotics", employers)).toEqual([
      "Led the Kafka migration for the fleet telemetry platform.",
      "Built the alerting service that cut alert latency from 40s to 3s.",
    ]);
  });

  it("gives nothing for an employer the resume does not name", () => {
    expect(employerBullets(RESUME, "Fabrikam", employers)).toEqual([]);
    expect(employerBullets(RESUME, "", employers)).toEqual([]);
  });
});

describe("loadBaseResume", () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-base-resume-test-"));
    vi.stubEnv("XDG_DATA_HOME", tmpDir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loads the text of the resume the rules choose", async () => {
    const ai = saveResume(Buffer.from(RESUME), "text/plain", "resume-ai");
    const other = saveResume(Buffer.from("Other resume"), "text/plain", "resume-other");
    const profile = {
      resumes: [{ id: "resume-other", label: "Other", path: other.path, uploadedAt: NOW }, { id: "resume-ai", label: "AI", path: ai.path, uploadedAt: NOW }],
      resumeRules: [{ pattern: "\\bAI\\b", resumeId: "resume-ai" }],
      defaultResumeId: "resume-other",
    };
    expect(await loadBaseResume({ title: "Principal AI Engineer", description: "" }, profile)).toEqual({ id: "resume-ai", text: RESUME });
    expect(await loadBaseResume({ title: "Pastry chef", description: "" }, profile)).toEqual({ id: "resume-other", text: "Other resume" });
  });

  it("gives null, never an error, when nothing is chosen or the file is gone", async () => {
    expect(await loadBaseResume({ title: "Engineer", description: "" }, undefined)).toBeNull();
    expect(await loadBaseResume({ title: "Engineer", description: "" }, { resumes: [{ id: "gone", label: "Gone", path: path.join(tmpDir, "gone.enc"), uploadedAt: NOW }] })).toBeNull();
  });
});
