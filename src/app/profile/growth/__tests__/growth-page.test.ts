// The Career Growth / Skill-Bridge page (PANT-2180): an archetype from
// config or a pasted job description against the career graph. Every
// project and passage here is invented.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => ({ careerGrowth: { archetypes: [{ name: "Streaming Architect", requirements: [{ name: "Kafka", weight: 3 }, { name: "Flink" }] }] } }),
}));
vi.mock("@/lib/career-growth/skill-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/career-growth/skill-bridge")>();
  return { ...actual, computeSkillBridge: (target: Parameters<typeof actual.computeSkillBridge>[0]) => actual.computeSkillBridge(target, { db, now: "2026-12-10T00:00:00Z" }) };
});

import { addCareerEvidence, upsertCareerNode } from "@/lib/experience-graph/index";
import { openIsolatedDb } from "@/lib/store/db";
import GrowthPage from "../page";

const db = openIsolatedDb();
const kafka = upsertCareerNode({ kind: "skill", name: "Kafka", fluencyTier: "proficient", lastPracticedAt: "2026-10-01" }, { db });
addCareerEvidence({ nodeId: kafka.id }, { sourceKind: "document", source: "resume", passage: "Ran Kafka pipelines at 2M events per second." }, { db });

const render = async (params: Record<string, string>) => renderToStaticMarkup(await GrowthPage({ searchParams: Promise.resolve(params) }));

describe("growth page", () => {
  it("offers the configured archetypes and a job-description form, with no report until asked", async () => {
    const html = await render({});
    expect(html).toContain("Streaming Architect");
    expect(html).toContain("Compare with job description");
    expect(html).not.toContain("Plan");
  });

  it("reports an archetype: verified with its evidence, the rest unknown, and a plan", async () => {
    const html = await render({ archetype: "streaming architect" });
    expect(html).toContain("Streaming Architect: 2 requirements, 50% covered");
    expect(html).toContain("Ran Kafka pipelines at 2M events per second.");
    expect(html).toContain("Flink");
    expect(html).toContain("unknown");
    expect(html).toContain("Plan");
  });

  it("reads a pasted job description and names an unknown archetype", async () => {
    expect(await render({ title: "Data Engineer", text: "Kafka and Terraform." })).toContain("Data Engineer: 2 requirements");
    expect(await render({ archetype: "Nope" })).toContain("No archetype");
  });
});
