// The tailored resume engine (PANT-2013). Every person, company, project
// and URL here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { addCareerEvidence, linkCareerNodes, removeCareerNode, upsertCareerNode, upsertSkillVersion } from "../../store/career-graph.js";
import { recordScan } from "../../store/gigs.js";
import { recordApplication } from "../../store/applications.js";
import { TAILORED_RESUME_SCHEMA, attachTailoredResume, getTailoredResume, getTailoredResumePdf, listTailoredResumes, saveTailoredResume } from "../../store/tailored-resumes.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { renderResumeMarkdown, renderResumePdf, type ResumeDocument } from "../resume-render.js";
import { composeTailoredResume, resumeHeaderFromConfig, reviewTailoredResume, tailoredResumeFile, tailorResume, tailoringFallbackReason, verifyTailoredResume } from "../tailored-resume.js";

const temp = useTempDb("tailored-resume");
const HEADER = { name: "Ada Example", headline: "Platform engineer", email: "ada@example.com", links: ["https://ada.example.com"] };

function gig(externalId = "r1", description = "You will run Kafka and Apache Pulsar in TypeScript services for healthcare data.", title = "Staff platform engineer") {
  recordScan([{ sourceId: "exampleboard", isFullScan: false, gigs: [{ sourceId: "exampleboard", externalId, title, description, company: "Contoso Health", url: `https://jobs.example.com/roles/${externalId}` }] }], { db: temp.db() });
  return `exampleboard:${externalId}`;
}

function seed() {
  const db = temp.db();
  const employer = upsertCareerNode({ kind: "employer", name: "Northwind Robotics", attributes: { start: "2019-03", end: "2023-06" } }, { db });
  const role = upsertCareerNode({ kind: "role", name: "Staff Engineer", attributes: { start: "2020-01", end: "2023-06" } }, { db });
  const project = upsertCareerNode({ kind: "project", name: "Fleet Telemetry" }, { db });
  const kafka = upsertCareerNode({ kind: "skill", name: "Kafka" }, { db });
  const typescript = upsertCareerNode({ kind: "skill", name: "TypeScript" }, { db });
  const pulsar = upsertCareerNode({ kind: "skill", name: "Pulsar" }, { db });
  const live = upsertCareerNode({ kind: "deployment", name: "https://telemetry.example.com", attributes: { url: "https://telemetry.example.com", provider: "vercel" } }, { db });
  const outcome = upsertCareerNode({ kind: "outcome", name: "Cut alert latency from 40s to 3s" }, { db });
  linkCareerNodes({ fromId: role.id, toId: employer.id, relation: "role_at" }, { db });
  linkCareerNodes({ fromId: project.id, toId: employer.id, relation: "part_of" }, { db });
  linkCareerNodes({ fromId: project.id, toId: kafka.id, relation: "uses_skill" }, { db });
  linkCareerNodes({ fromId: project.id, toId: typescript.id, relation: "uses_skill" }, { db });
  linkCareerNodes({ fromId: project.id, toId: live.id, relation: "deployed_as" }, { db });
  linkCareerNodes({ fromId: project.id, toId: outcome.id, relation: "achieved" }, { db });
  upsertSkillVersion({ skillId: kafka.id, version: "3.6" }, { db });
  addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Led the Kafka migration for the Northwind fleet telemetry platform." }, { db });
  addCareerEvidence({ nodeId: employer.id }, { sourceKind: "document", source: "resume.pdf", passage: "Owned the TypeScript consumer services behind the telemetry platform." }, { db });
  addCareerEvidence({ nodeId: project.id }, {
    sourceKind: "repo",
    source: "repo:fleet-telemetry",
    passage: "Built the Fleet Telemetry ingest on Kafka and TypeScript. Handled two billion events a day. I have no Rust experience at all.",
  }, { db });
  addCareerEvidence({ nodeId: kafka.id }, { sourceKind: "document", source: "resume.pdf", passage: "Ran Kafka event pipelines." }, { db });
  addCareerEvidence({ nodeId: typescript.id }, { sourceKind: "document", source: "resume.pdf", passage: "Wrote TypeScript services." }, { db });
  const cross = linkCareerNodes({ fromId: kafka.id, toId: pulsar.id, relation: "cross_knowledge", rationale: "Both are partitioned logs with consumer groups." }, { db });
  addCareerEvidence({ edgeId: cross.id }, { sourceKind: "answer", source: "answer:pulsar", passage: "Kafka transfers to Pulsar", ownerConfirmed: true }, { db });
  return { employer, role, project, kafka, outcome, cross };
}

describe("tailorResume", () => {
  it("writes a resume from the graph facts that back the listing, every line cited, and stores it ready", () => {
    const ids = seed();
    const key = gig();
    const { record, pdf } = tailorResume(key, { db: temp.db(), header: HEADER });

    expect(record.status).toBe("ready");
    expect(record.grounding.warnings).toEqual([]);
    expect(record.grounding.problems).toEqual([]);
    expect(record.markdown).toContain("# Ada Example");
    expect(record.markdown).toContain("Platform engineer | ada@example.com | https://ada.example.com");
    expect(record.markdown).toContain("### Northwind Robotics · 2019-03 – 2023-06");
    expect(record.markdown).toContain("Staff Engineer · 2020-01 – 2023-06");
    expect(record.markdown).toContain("- Led the Kafka migration for the Northwind fleet telemetry platform.");
    expect(record.markdown).toContain("- Built the Fleet Telemetry ingest on Kafka and TypeScript.");
    expect(record.markdown).toContain("- Cut alert latency from 40s to 3s");
    expect(record.markdown).toContain("- Live: https://telemetry.example.com");
    expect(record.markdown).toContain("- Kafka 3.6");
    expect(record.markdown).toContain("- Kafka transfers to Pulsar. Both are partitioned logs with consumer groups.");
    // A volunteered lack and a requirement the graph knows nothing about are both left out.
    expect(record.markdown).not.toMatch(/Rust/);
    expect(record.markdown).not.toMatch(/health/i);
    expect(record.requirements.unknown.some((r) => /health/i.test(r))).toBe(true);
    expect(record.requirements.direct).toEqual(expect.arrayContaining(["Kafka", "TypeScript"]));

    // Each line names the graph facts it came from.
    const cited = (text: string) => record.citations.find((c) => c.text === text)?.ids;
    expect(cited("Built the Fleet Telemetry ingest on Kafka and TypeScript.")).toEqual([`graph:${ids.project.id}`]);
    expect(cited("Cut alert latency from 40s to 3s")).toEqual([`graph:${ids.outcome.id}`]);
    expect(cited("Kafka transfers to Pulsar. Both are partitioned logs with consumer groups.")).toEqual([`graph-cross:${ids.cross.id}`]);
    expect(cited("Ada Example")).toEqual(["profile:name"]);

    expect(pdf.subarray(0, 8).toString("latin1")).toBe("%PDF-1.4");
    expect(getTailoredResumePdf(record.id, { db: temp.db() })!.equals(pdf)).toBe(true);
  });

  it("is deterministic: the same graph and listing give the same Markdown and PDF bytes", () => {
    seed();
    const key = gig();
    const first = tailorResume(key, { db: temp.db(), header: HEADER, now: "2026-12-01T00:00:00.000Z" });
    const second = tailorResume(key, { db: temp.db(), header: HEADER, now: "2026-12-02T00:00:00.000Z" });
    expect(second.record.markdown).toBe(first.record.markdown);
    expect(second.record.pdfSha256).toBe(first.record.pdfSha256);
    expect(listTailoredResumes(key, { db: temp.db() }).map((r) => r.id)).toEqual([second.record.id, first.record.id]);
  });

  it("blocks a resume when the graph backs nothing in the listing", () => {
    const key = gig("r2", "Underwater basket weaving.", "Basket weaver");
    const { record } = tailorResume(key, { db: temp.db(), header: HEADER });
    expect(record.status).toBe("blocked");
    expect(record.grounding.problems).toContain("the career graph backs nothing this listing asks for");
  });

  it("sends the stored resume instead of tailoring a listing with nothing to tailor to (PANT-3062)", () => {
    seed();
    const db = temp.db();
    expect(tailoringFallbackReason({ description: "" }, { db })).toBe("the listing has no description to tailor to");
    expect(tailoringFallbackReason({ description: null }, { db })).toBe("the listing has no description to tailor to");
    expect(tailoringFallbackReason({ description: "Join our faculty. Teach two sections a term." }, { db }))
      .toBe("the listing's description names no requirement the career graph backs");
    // A requirement backed only by an owner-confirmed transfer still gives the resume something to say.
    expect(tailoringFallbackReason({ description: "You will run Apache Pulsar." }, { db })).toBeNull();
    expect(tailoringFallbackReason({ description: "You will run Kafka in TypeScript services." }, { db })).toBeNull();
  });

  it("re-checks a stored resume against the graph as it is now", () => {
    const ids = seed();
    const { record } = tailorResume(gig(), { db: temp.db(), header: HEADER });
    expect(verifyTailoredResume(record.id, { db: temp.db() })).toMatchObject({ current: true, stale: [] });
    removeCareerNode(ids.outcome.id, { db: temp.db() });
    const check = verifyTailoredResume(record.id, { db: temp.db() });
    expect(check.current).toBe(false);
    expect(check.stale).toEqual([expect.objectContaining({ text: "Cut alert latency from 40s to 3s", id: `graph:${ids.outcome.id}` })]);
    expect(check.unchecked).toContain("profile:email");
  });
});

describe("the grounding gate", () => {
  const doc = (bullet: string, citations: Array<{ id: string; quote: string }>): ResumeDocument => ({
    name: { text: "Ada Example", citations: [{ id: "profile:name", quote: "Ada Example" }] },
    header: [],
    sections: [{ title: "Projects", entries: [{ lines: [], bullets: [{ text: bullet, citations }] }] }],
  });
  const sources = new Map([
    ["profile:name", "Ada Example"],
    ["graph:1", "Fleet Telemetry\nBuilt the ingest on Kafka. I have no Rust experience."],
  ]);

  it("passes a line made of quoted facts and separators", () => {
    const review = reviewTailoredResume(doc("Fleet Telemetry · Built the ingest on Kafka.", [{ id: "graph:1", quote: "Fleet Telemetry" }, { id: "graph:1", quote: "Built the ingest on Kafka." }]), sources);
    expect(review.blocked).toBe(false);
  });

  it("blocks an invented claim, even with a citation attached", () => {
    const review = reviewTailoredResume(doc("Built the ingest on Kafka for a Fortune 500 bank.", [{ id: "graph:1", quote: "Built the ingest on Kafka." }]), sources);
    expect(review.blocked).toBe(true);
    expect(review.grounding.warnings).toEqual([expect.objectContaining({ reason: "unsourced" })]);
  });

  it("blocks a volunteered lack, even when a graph passage says it", () => {
    const review = reviewTailoredResume(doc("I have no Rust experience.", [{ id: "graph:1", quote: "I have no Rust experience." }]), sources);
    expect(review.blocked).toBe(true);
    expect(review.grounding.warnings).toEqual([expect.objectContaining({ reason: "unverified-negative" })]);
  });

  it("blocks a placeholder and a resume with no name", () => {
    const placeholder = reviewTailoredResume(doc("[Add a metric]", [{ id: "graph:1", quote: "Fleet Telemetry" }]), sources);
    expect(placeholder.blocked).toBe(true);
    const unnamed = reviewTailoredResume({ ...doc("Fleet Telemetry", [{ id: "graph:1", quote: "Fleet Telemetry" }]), name: { text: "", citations: [] } }, sources);
    expect(unnamed.grounding.problems).toContain("no name: set profile.name in config");
  });
});

describe("the applications ledger", () => {
  it("records which tailored resume was sent, from a tailored:<id> resumeUsed", () => {
    seed();
    const key = gig();
    const { record } = tailorResume(key, { db: temp.db(), header: HEADER });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-tailored-file-"));
    try {
      const file = tailoredResumeFile(record.id, { db: temp.db(), dir });
      expect(file.id).toBe(`tailored:${record.id}`);
      expect(fs.readFileSync(file.fileRef).equals(getTailoredResumePdf(record.id, { db: temp.db() })!)).toBe(true);
      const application = recordApplication({ gigKey: key, channel: "greenhouse", resumeUsed: file.id, answersUsed: null, confirmation: null }, { db: temp.db() });
      expect(application.tailoredResumeId).toBe(record.id);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never links or writes out a blocked resume, or one generated for another gig", () => {
    seed();
    const blockedKey = gig("r3", "Underwater basket weaving.", "Basket weaver");
    const blocked = tailorResume(blockedKey, { db: temp.db(), header: HEADER }).record;
    expect(() => tailoredResumeFile(blocked.id, { db: temp.db(), dir: os.tmpdir() })).toThrow(/grounding gate/);
    const application = recordApplication({ gigKey: blockedKey, channel: "manual", resumeUsed: `tailored:${blocked.id}`, answersUsed: null, confirmation: null }, { db: temp.db() });
    // The submission is still recorded; only the link is withheld.
    expect(application.tailoredResumeId).toBeNull();
    expect(() => attachTailoredResume(blockedKey, blocked.id, { db: temp.db() })).toThrow(/grounding gate/);

    const other = tailorResume(gig("r4"), { db: temp.db(), header: HEADER }).record;
    expect(() => attachTailoredResume(blockedKey, other.id, { db: temp.db() })).toThrow(/generated for/);
  });

  it("attaches a ready resume to an application recorded without one", () => {
    seed();
    const key = gig();
    recordApplication({ gigKey: key, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null }, { db: temp.db() });
    const { record } = tailorResume(key, { db: temp.db(), header: HEADER });
    attachTailoredResume(key, record.id, { db: temp.db() });
    const row = temp.db().prepare("SELECT tailored_resume_id FROM applications WHERE gig_key = ?").get(key) as { tailored_resume_id: number };
    expect(row.tailored_resume_id).toBe(record.id);
  });
});

describe("rendering", () => {
  const resume = (bullets: number): ResumeDocument => ({
    name: { text: "Ada (A.) Example", citations: [] },
    header: [{ text: "ada@example.com", citations: [] }],
    sections: [{
      title: "Projects",
      entries: [{ title: { text: "Fleet Telemetry", citations: [] }, lines: [], bullets: Array.from({ length: bullets }, (_, i) => ({ text: `Shipped release ${i + 1} — on time`, citations: [] })) }],
    }],
  });

  it("writes Markdown with one heading level per part", () => {
    expect(renderResumeMarkdown(resume(2))).toBe(
      "# Ada (A.) Example\n\nada@example.com\n\n## Projects\n\n### Fleet Telemetry\n\n- Shipped release 1 — on time\n- Shipped release 2 — on time\n",
    );
  });

  it("writes a text PDF that escapes its strings and breaks onto new pages", () => {
    const short = renderResumePdf(resume(2)).toString("latin1");
    expect(short).toContain("(Ada \\(A.\\) Example) Tj");
    expect(short).toContain("/Count 1");
    expect(short).toContain("(Shipped release 1 \x97 on time) Tj");
    expect(renderResumePdf(resume(120)).toString("latin1")).toMatch(/\/Count [2-9]/);
    expect(renderResumePdf(resume(120), "compact").length).toBeLessThan(renderResumePdf(resume(120), "classic").length + 1);
  });
});

describe("resumeHeaderFromConfig", () => {
  it("takes the header from the raw config and never carries an env: reference", () => {
    expect(resumeHeaderFromConfig({
      profile: { name: " Ada Example " },
      applyProfile: { email: "ada@example.com", phone: "env:APPLY_PHONE", headline: "Platform engineer", linkedInUrl: "" },
    })).toEqual({ name: "Ada Example", headline: "Platform engineer", email: "ada@example.com", phone: undefined, linkedInUrl: undefined });
    expect(resumeHeaderFromConfig(undefined).name).toBe("");
  });
});

describe("resume hygiene (PANT-2813)", () => {
  it("reads a raw CSV export row as its prose and keeps owner answers off the resume", () => {
    const ids = seed();
    const db = temp.db();
    addCareerEvidence({ nodeId: ids.employer.id }, {
      sourceKind: "document",
      source: "linkedin:Positions.csv",
      passage: 'Northwind Robotics,Staff Engineer,"Moved the telemetry fleet onto Kafka with TypeScript consumers.","Austin, TX",Mar 2019,Jun 2023',
    }, { db });
    addCareerEvidence({ nodeId: ids.kafka.id }, {
      sourceKind: "answer",
      source: "answer:kafka-scale",
      passage: "Has the owner run Kafka at scale?\nOwner-confirmed: has not worked with Kafka Streams. No to all.",
      ownerConfirmed: true,
    }, { db });
    const { record } = tailorResume(gig(), { db, header: HEADER });

    expect(record.status).toBe("ready");
    expect(record.markdown).toContain("Moved the telemetry fleet onto Kafka with TypeScript consumers.");
    expect(record.markdown).not.toMatch(/","|Austin, TX|Mar 2019,/);
    expect(record.markdown).not.toMatch(/\?|Owner-confirmed|has not worked|No to all/i);
  });

  it("blocks a resume whose lines hold a CSV fragment or an owner note", () => {
    const doc: ResumeDocument = {
      name: { text: "Ada Example", citations: [{ id: "profile:name", quote: "Ada Example" }] },
      header: [],
      sections: [{ title: "Experience", entries: [{ lines: [], bullets: [
        { text: 'Stack: Swift, Core ML","Austin, TX",Jan 2025', citations: [{ id: "graph:1", quote: 'Stack: Swift, Core ML","Austin, TX",Jan 2025' }] },
        { text: "Owner-confirmed Kafka work.", citations: [{ id: "graph:1", quote: "Owner-confirmed Kafka work." }] },
      ] }] }],
    };
    const sources = new Map([["profile:name", "Ada Example"], ["graph:1", 'Stack: Swift, Core ML","Austin, TX",Jan 2025 Owner-confirmed Kafka work.']]);
    const review = reviewTailoredResume(doc, sources);
    const problems = review.grounding.problems;
    expect(review.blocked).toBe(true);
    expect(problems.some((p) => p.startsWith("hygiene:csv-artifact"))).toBe(true);
    expect(problems.some((p) => p.startsWith("hygiene:owner-note"))).toBe(true);
  });
});

describe("the headline (PANT-2813)", () => {
  const OWNER = { name: "Ada Example", headline: "Fractional CTO & Founder" };
  function roles() {
    const db = temp.db();
    const held = [
      { name: "Solutions Architect", start: "2015-02", end: "2020-11" },
      { name: "Forward Deployed Engineer", start: "2021-01", end: "2022-06" },
      { name: "Director of Engineering", start: "2022-07", end: "2024-03" },
      { name: "Fractional CTO", start: "2024-04", end: "" },
    ].map(({ name, start, end }) => upsertCareerNode({ kind: "role", name, attributes: { start, end } }, { db }));
    upsertCareerNode({ kind: "role", name: "Architect?\nhas not worked", attributes: { start: "2026-01" } }, { db });
    return held;
  }
  const headline = (title: string, header: { name: string; headline?: string } = OWNER) =>
    composeTailoredResume({ title }, header, { db: temp.db() }).resume.header[0];

  it.each([
    ["Forward Deployed Engineer (FDE)", "Forward Deployed Engineer"],
    ["Senior AI Architect", "Solutions Architect"],
    ["Director, Platform Engineering", "Director of Engineering"],
  ])("takes the career title that fits %s", (title, expected) => {
    const held = roles();
    const line = headline(title);
    expect(line?.text).toBe(expected);
    expect(line?.citations).toEqual([{ id: `graph:${held.find(({ name }) => name === expected)!.id}`, quote: expected }]);
  });

  it("keeps the configured headline when it already fits the listing (CTO)", () => {
    roles();
    expect(headline("Fractional CTO")).toEqual({ text: "Fractional CTO & Founder", citations: [{ id: "profile:headline", quote: "Fractional CTO & Founder" }] });
  });

  it("falls back to the configured headline when no career title fits, and invents none", () => {
    roles();
    expect(headline("Pastry chef")?.text).toBe("Fractional CTO & Founder");
    expect(headline("Pastry chef", { name: "Ada Example" })).toBeUndefined();
  });
});

describe("rich resumes (PANT-2816)", () => {
  const OWNER = { name: "Ada Example", headline: "Fractional CTO & Founder" };
  const LISTING = "You will build retrieval systems in Python and PyTorch for clinical teams.";
  const BASE = {
    id: "resume-ai",
    text: [
      "EXPERIENCE",
      "Contoso Health — Principal AI Architect, 2023 – Present",
      "• Designed the retrieval pipeline behind the clinical support assistant in Python.",
      "• Cut model serving cost by 60% with batched PyTorch inference.",
      "• Led a team of six engineers across two time zones.",
      "Northwind Robotics — Staff Engineer, 2019 – 2023",
      "• Built the alerting service that cut alert latency from 40s to 3s.",
      "",
      "SKILLS",
      "• Python, PyTorch, Kafka",
    ].join("\n"),
  };

  function graph() {
    const db = temp.db();
    const contoso = upsertCareerNode({ kind: "employer", name: "Contoso Health", attributes: { start: "2023-07" } }, { db });
    const northwind = upsertCareerNode({ kind: "employer", name: "Northwind Robotics", attributes: { start: "2019-03", end: "2023-06" } }, { db });
    const fabrikam = upsertCareerNode({ kind: "employer", name: "Fabrikam Consulting", attributes: { start: "2015-01", end: "2019-02" } }, { db });
    const architect = upsertCareerNode({ kind: "role", name: "Principal AI Architect", attributes: { start: "2023-07" } }, { db });
    const python = upsertCareerNode({ kind: "skill", name: "Python" }, { db });
    const pytorch = upsertCareerNode({ kind: "skill", name: "PyTorch" }, { db });
    const assistant = upsertCareerNode({ kind: "project", name: "Clinical Assistant" }, { db });
    const coins = upsertCareerNode({ kind: "project", name: "coin-finder-desktop" }, { db });
    linkCareerNodes({ fromId: architect.id, toId: contoso.id, relation: "role_at" }, { db });
    linkCareerNodes({ fromId: assistant.id, toId: contoso.id, relation: "part_of" }, { db });
    for (const skill of [python, pytorch]) linkCareerNodes({ fromId: assistant.id, toId: skill.id, relation: "uses_skill" }, { db });
    linkCareerNodes({ fromId: coins.id, toId: python.id, relation: "uses_skill" }, { db });
    addCareerEvidence({ nodeId: contoso.id }, { sourceKind: "document", source: "linkedin", passage: "Stack: Python, PyTorch, Postgres" }, { db });
    addCareerEvidence({ nodeId: northwind.id }, { sourceKind: "document", source: "resume.pdf", passage: "Led the Kafka migration for the Northwind fleet telemetry platform." }, { db });
    addCareerEvidence({ nodeId: fabrikam.id }, { sourceKind: "answer", source: "interview", passage: "Did small consulting work for a few startups as well." }, { db });
    addCareerEvidence({ nodeId: fabrikam.id }, { sourceKind: "document", source: "notes", passage: "Did small consulting work for a few startups as well." }, { db });
    addCareerEvidence({ nodeId: assistant.id }, {
      sourceKind: "repo",
      source: "repo:clinical-assistant",
      passage: "> Indexes clinical notes with Python and PyTorch embeddings.\n> Choose your vault folder on first launch.",
    }, { db });
    addCareerEvidence({ nodeId: coins.id }, { sourceKind: "repo", source: "repo:coin-finder-desktop", passage: "A desktop app in Python that finds rare coin listings." }, { db });
    return { contoso, architect };
  }

  it("puts the base resume's bullets first, cited to it, and is ready", () => {
    graph();
    const key = gig("r9", LISTING, "Principal AI Engineer");
    const { record } = tailorResume(key, { db: temp.db(), header: OWNER, baseResume: BASE });

    expect(record.status).toBe("ready");
    expect(record.grounding.problems).toEqual([]);
    const contoso = record.markdown.slice(record.markdown.indexOf("### Contoso Health"), record.markdown.indexOf("### Northwind Robotics"));
    expect(contoso.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- Designed the retrieval pipeline behind the clinical support assistant in Python.",
      "- Cut model serving cost by 60% with batched PyTorch inference.",
      "- Led a team of six engineers across two time zones.",
      "- Stack: Python, PyTorch, Postgres",
    ]);
    expect(record.markdown).toContain("- Built the alerting service that cut alert latency from 40s to 3s.");
    expect(record.markdown).toContain("- Led the Kafka migration for the Northwind fleet telemetry platform.");
    const cited = (text: string) => record.citations.find((c) => c.text === text)?.ids;
    expect(cited("Cut model serving cost by 60% with batched PyTorch inference.")).toEqual(["resume:resume-ai"]);

    const check = verifyTailoredResume(record.id, { db: temp.db() });
    expect(check).toMatchObject({ current: true, stale: [] });
    expect(check.unchecked).toContain("resume:resume-ai");
  });

  it("leaves out an employer with nothing to show, a casual aside and an off-listing project", () => {
    graph();
    const { record } = tailorResume(gig("r9", LISTING, "Principal AI Engineer"), { db: temp.db(), header: OWNER, baseResume: BASE });
    expect(record.markdown).not.toMatch(/Fabrikam|consulting work/);
    expect(record.markdown).not.toMatch(/coin-finder|rare coin/);
    expect(record.markdown).toContain("### Clinical Assistant");
    expect(record.markdown).toContain("- Indexes clinical notes with Python and PyTorch embeddings.");
    expect(record.markdown).not.toMatch(/^- >|vault folder/m);
    // No heading without a bullet under it.
    const lines = record.markdown.split("\n");
    lines.forEach((line, index) => {
      if (!line.startsWith("### ")) return;
      const next = lines.slice(index + 1).find((l) => l.startsWith("### ") || l.startsWith("## ") || l.startsWith("- "));
      expect(next?.startsWith("- "), `${line} has no bullets`).toBe(true);
    });
  });

  it("never puts another employer's or a project's bullets under an employer (review on PR #456)", () => {
    graph();
    const text = [
      "Contoso Health — Principal AI Architect, 2023 – Present",
      "• Designed the retrieval pipeline behind the clinical support assistant in Python.",
      "Acme Rockets — Avionics Lead, 2021 – 2023",
      "• Shipped the guidance firmware in Python and PyTorch used on forty orbital launches.",
      "• Grew the avionics team from three to eleven engineers.",
      "Northwind Robotics — Staff Engineer, 2019 – 2021",
      "• Built the alerting service that cut alert latency from 40s to 3s.",
      "",
      "SELECTED PROJECTS",
      "• coin-finder-desktop: a Python wallet recovery tool for lost cryptocurrency keys.",
      "CORE COMPETENCIES",
      "• Python, PyTorch, Kafka, TypeScript, Postgres",
    ].join("\n");
    const { record } = tailorResume(gig("r9", LISTING, "Principal AI Engineer"), { db: temp.db(), header: OWNER, baseResume: { id: "resume-ai", text } });
    expect(record.markdown).not.toMatch(/guidance firmware|avionics|coin-finder|wallet recovery|Kafka, TypeScript, Postgres/);
    const contoso = record.markdown.slice(record.markdown.indexOf("### Contoso Health"), record.markdown.indexOf("### Northwind Robotics"));
    expect(contoso).toContain("- Designed the retrieval pipeline behind the clinical support assistant in Python.");
    // Contoso keeps one accomplishment only, so the resume is too thin to send.
    expect(record.status).toBe("sparse");
  });

  it("is sparse without the base resume, and says why", () => {
    graph();
    const { record } = tailorResume(gig("r9", LISTING, "Principal AI Engineer"), { db: temp.db(), header: OWNER });
    expect(record.status).toBe("sparse");
    expect(record.grounding.sparse).toMatch(/of the 3 most recent employers carry 2 or more accomplishment bullets; 2 are needed/);
    expect(() => tailoredResumeFile(record.id, { db: temp.db() })).toThrow(/too sparse/);
  });

  it("heads the resume with the career title that fits the listing, unless the headline is static", () => {
    const { architect } = graph();
    const headline = (header: Parameters<typeof composeTailoredResume>[1]) =>
      composeTailoredResume({ title: "Principal AI Engineer", description: LISTING }, header, { db: temp.db(), baseResume: BASE }).resume.header[0];
    expect(headline(OWNER)).toEqual({ text: "Principal AI Architect", citations: [{ id: `graph:${architect.id}`, quote: "Principal AI Architect" }] });
    expect(headline({ ...OWNER, headlineMode: "static" })?.text).toBe("Fractional CTO & Founder");
  });
});

describe("the tailored resume store (PANT-2816)", () => {
  it("rebuilds a table made before 'sparse' existed, keeping its rows and ids", () => {
    const db = temp.db();
    db.exec(TAILORED_RESUME_SCHEMA.replace(", 'sparse'", ""));
    db.prepare(`INSERT INTO tailored_resumes (id, gig_key, template, status, markdown, pdf, pdf_sha256, citations, grounding, requirements, created_at)
      VALUES (7, 'exampleboard:old', 'classic', 'ready', '# Old', x'25504446', 'sha', '[]', '{"problems":[],"warnings":[]}', '{}', '2026-01-01T00:00:00.000Z')`).run();
    expect(() => db.prepare("UPDATE tailored_resumes SET status = 'sparse' WHERE id = 7").run()).toThrow(/CHECK/);

    expect(getTailoredResume(7, { db })).toMatchObject({ id: 7, gigKey: "exampleboard:old", status: "ready", markdown: "# Old" });
    const sparse = saveTailoredResume({
      gigKey: "exampleboard:new", template: "classic", status: "sparse", markdown: "# New", pdf: Buffer.from("%PDF"),
      citations: [], grounding: { problems: [], warnings: [], sparse: "too little" } as never, requirements: {} as never,
    }, { db });
    expect(sparse).toMatchObject({ id: 8, status: "sparse" });
    expect(getTailoredResumePdf(7, { db })!.toString("latin1")).toBe("%PDF");
  });
});
