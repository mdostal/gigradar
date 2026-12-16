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

  // Review on PR #456: a bullet under the wrong employer is a false claim; a lost one only falls back to the stored resume.
  it("ends a block at an employer the graph does not hold", () => {
    const text = [
      "Contoso Health — Principal AI Architect, 2023 – Present",
      "• Designed the retrieval pipeline behind the clinical support assistant.",
      "Acme Rockets — Avionics Lead, 2021 – 2023",
      "• Shipped the guidance firmware used on forty orbital launches.",
      "• Grew the avionics team from three to eleven engineers.",
      "Northwind Robotics — Staff Engineer, 2019 – 2021",
      "• Led the Kafka migration for the fleet telemetry platform.",
    ].join("\n");
    expect(employerBullets(text, "Contoso Health", employers)).toEqual(["Designed the retrieval pipeline behind the clinical support assistant."]);
    expect(employerBullets(text, "Northwind Robotics", employers)).toEqual(["Led the Kafka migration for the fleet telemetry platform."]);
  });

  it("ends a block at a heading it does not know", () => {
    const text = [
      "Northwind Robotics — Staff Engineer, 2019 – 2023",
      "• Led the Kafka migration for the fleet telemetry platform.",
      "",
      "SELECTED PROJECTS",
      "• coin-finder-desktop: a Python wallet recovery tool for lost cryptocurrency keys.",
      "Core competencies:",
      "• Python, PyTorch, Kafka, TypeScript, Postgres",
    ].join("\n");
    expect(employerBullets(text, "Northwind Robotics", employers)).toEqual(["Led the Kafka migration for the fleet telemetry platform."]);
  });

  it("matches an employer whose legal suffix one side leaves off", () => {
    const text = [
      "Contoso Health Inc.",
      "• Designed the retrieval pipeline behind the clinical support assistant.",
      "Two Car Garage",
      "Founder, 2016 – 2019",
      "• Built a booking app used by forty local garages.",
    ].join("\n");
    const graph = ["Contoso Health", "Two Car Garage LLC"];
    expect(employerBullets(text, "Two Car Garage LLC", graph)).toEqual(["Built a booking app used by forty local garages."]);
    expect(employerBullets(text, "Contoso Health", graph)).toEqual(["Designed the retrieval pipeline behind the clinical support assistant."]);
  });

  it("does not start or end a block on the second line of a wrapped bullet", () => {
    const text = [
      "Contoso Health — Principal AI Architect, 2023 – Present",
      "• Migrated the clinical data platform off the stack inherited from",
      "Northwind Robotics, cutting hosting cost by 30%.",
      "• Designed the retrieval pipeline behind the clinical support assistant.",
      "Northwind Robotics — Staff Engineer, 2019 – 2023",
      "• Led the Kafka migration for the fleet telemetry platform.",
    ].join("\n");
    expect(employerBullets(text, "Contoso Health", employers)).toEqual([
      "Migrated the clinical data platform off the stack inherited from Northwind Robotics, cutting hosting cost by 30%.",
      "Designed the retrieval pipeline behind the clinical support assistant.",
    ]);
    expect(employerBullets(text, "Northwind Robotics", employers)).toEqual(["Led the Kafka migration for the fleet telemetry platform."]);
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
