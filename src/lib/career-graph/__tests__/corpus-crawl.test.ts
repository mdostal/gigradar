// Deep corpus crawl (PANT-2018): deterministic claims, every LinkedIn file,
// multi-format corpora, owner ground-truth rules, feeds, multi-repo
// discovery with git timelines, the source registry and the gap map.
// Every person, company, project, email and URL here is invented.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { feedItemLinks, ingestProfileCorpus, parseGroundTruthFile } from "../../profile-ingestion/corpus.js";
import { deterministicClaims, LINKEDIN_FILES, parseLinkedInCsv } from "../../profile-ingestion/deterministic.js";
import { PROFILE_RULE_CATEGORY } from "../../profile-ingestion/overrides.js";
import type { ProfileClaim } from "../../profile-ingestion/tree.js";
import { listApplicantAnswers, saveApplicantAnswer } from "../../store/answers.js";
import { addCareerEvidence, careerGraphStats, findCareerNode, listCareerEvidence, upsertCareerNode } from "../../store/career-graph.js";
import { listCorpusSources, corpusSourceSummary } from "../../store/corpus-sources.js";
import { closeDb } from "../../store/db.js";
import { computeKnowledgeGaps, refreshKnowledgeGaps, storedKnowledgeLevels } from "../gaps.js";
import { discoverRepos, gitTimeline, importRepo, ingestCareerGraph, isDecisionRecord } from "../ingest.js";

let dataDir: string;
let work: string;
let savedXdg: string | undefined;
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-crawl-data-"));
  work = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-crawl-work-"));
  savedXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;
});
afterEach(() => {
  closeDb();
  if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = savedXdg;
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

function write(rel: string, text: string) {
  const file = path.join(work, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const GIT_ID = ["-c", "user.name=Test Author", "-c", "commit.gpgsign=false"];
function gitRepo(rel: string, files: Record<string, string>, commits: Array<{ email: string; date: string }>) {
  const repo = path.join(work, rel);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  }
  commits.forEach(({ email, date }, index) => {
    fs.writeFileSync(path.join(repo, "log.txt"), String(index));
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, ...GIT_ID, "-c", `user.email=${email}`, "commit", "-q", "-m", `change ${index}`], {
      env: { ...process.env, GIT_AUTHOR_DATE: `${date}T12:00:00Z`, GIT_COMMITTER_DATE: `${date}T12:00:00Z` },
    });
  });
  return repo;
}

describe("deterministic extraction", () => {
  it("takes skills and dated roles from a resume without a model, old stacks included", () => {
    const claims = deterministicClaims(
      [
        "# Ilse Varga",
        "## Experience",
        "Senior Engineer, Brightwater Labs | Mar 2019 – Present",
        "Junior Developer at Copperfield Systems, 2004 - 2007",
        "",
        "## Skills",
        "- Languages: Go, TypeScript, Perl",
        "- Struts, CVS",
        "",
        "Tools: Terraform; Ansible",
      ].join("\n"),
    );
    const roles = claims.filter((claim) => claim.kind === "role");
    expect(roles).toEqual([
      expect.objectContaining({ name: "Senior Engineer", employer: "Brightwater Labs", start: "Mar 2019", end: "Present" }),
      expect.objectContaining({ name: "Junior Developer", employer: "Copperfield Systems", start: "2004", end: "2007" }),
    ]);
    const skills = claims.filter((claim) => claim.kind === "skill").map((claim) => claim.name);
    expect(skills).toEqual(expect.arrayContaining(["Go", "TypeScript", "Perl", "Struts", "CVS", "Terraform", "Ansible"]));
    // Each passage is a line of the document, as written.
    for (const claim of claims) expect(claim.passage.length).toBeGreaterThan(0);
  });

  it("parses every structured LinkedIn file and rejects the wrong columns", () => {
    const profile = parseLinkedInCsv("First Name,Last Name,Headline\nIlse,Varga,Platform engineer\n", LINKEDIN_FILES["profile.csv"]!);
    expect(profile).toEqual([expect.objectContaining({ kind: "person", name: "Ilse Varga" })]);
    const certs = parseLinkedInCsv("Name,Url,Authority,Started On,Finished On\nCloud Practitioner,,Example Cert Body,Jan 2021,\n", LINKEDIN_FILES["certifications.csv"]!);
    expect(certs).toEqual([expect.objectContaining({ kind: "skill", name: "Cloud Practitioner", start: "Jan 2021" })]);
    const endorsed = parseLinkedInCsv("Endorsement Date,Skill Name,Endorser First Name\n2022/01/01,Kubernetes,Pat\n", LINKEDIN_FILES["endorsement_received_info.csv"]!);
    expect(endorsed).toEqual([expect.objectContaining({ kind: "skill", name: "Kubernetes" })]);
    expect(() => parseLinkedInCsv("Foo,Bar\n1,2\n", LINKEDIN_FILES["positions.csv"]!)).toThrow(/Unrecognized/);
  });
});

describe("feeds and ground-truth rules", () => {
  it("lists RSS and Atom item links, skipping self links", () => {
    const rss = `<rss><channel><link>https://blog.example.test/</link><item><title>A</title><link>https://blog.example.test/a</link></item><item><link><![CDATA[https://blog.example.test/b?x=1&amp;y=2]]></link></item></channel></rss>`;
    expect(feedItemLinks(rss)).toEqual(["https://blog.example.test/a", "https://blog.example.test/b?x=1&y=2"]);
    const atom = `<feed><link rel="self" href="https://blog.example.test/feed.xml"/><entry><link rel="self" href="https://blog.example.test/x.xml"/><link href="https://blog.example.test/post-1"/></entry></feed>`;
    expect(feedItemLinks(atom)).toEqual(["https://blog.example.test/post-1"]);
  });

  it("reads rules from markdown json blocks with the prose line above as the statement", () => {
    const md = "# Rules\n\nCopperfield and Copperfield Systems are one employer.\n```json\n{\"op\":\"same-employer\",\"names\":[\"Copperfield\"],\"as\":\"Copperfield Systems\"}\n```\n\n```json\n{\"op\":\"bogus\"}\n```\n";
    const { rules, problems } = parseGroundTruthFile(md, "/x/ground-truth-rules/employers.md");
    expect(rules).toEqual([expect.objectContaining({ topic: "ground-truth:employers.md#1", statement: "Copperfield and Copperfield Systems are one employer." })]);
    expect(problems).toHaveLength(1);
  });
});

describe("multi-format corpus", () => {
  const quota = new Error("Claude Code usage limit reached: monthly cap for this workspace");

  function corpus() {
    write("corpus/resume-2008.txt", "Junior Developer at Copperfield Systems, 2004 - 2007\nSkills: Perl, CVS\n");
    write("corpus/notes/site.html", "<html><body><h1>Portfolio</h1><p>Skills: Elixir, Phoenix</p></body></html>");
    write("corpus/notes/talks.yaml", "talks:\n  - title: Ledger design\n");
    write("corpus/notes/meta.json", '{"note":"invented"}');
    write("corpus/linkedin/Certifications.csv", "Name,Url,Authority,Started On,Finished On\nCloud Practitioner,,Example Cert Body,Jan 2021,\n");
    write("corpus/MANIFEST.json", JSON.stringify({ sites: [], sitemaps: [], feeds: [], urls: [] }));
    write(
      "corpus/ground-truth-rules/employers.md",
      "Copperfield is Copperfield Systems.\n```json\n{\"op\":\"same-employer\",\"names\":[\"Copperfield\"],\"as\":\"Copperfield Systems\"}\n```\n",
    );
    return path.join(work, "corpus");
  }

  it("crawls html, json, yaml and LinkedIn files, keeps deterministic claims when the model fails, and registers every source", async () => {
    const root = corpus();
    const extract = vi.fn(async (): Promise<ProfileClaim[]> => {
      throw quota;
    });
    const result = await ingestProfileCorpus([root], [], [], extract);
    // The manifest and rule files are not documents.
    const documents = result.sources.filter((source) => source.kind === "document").map((source) => path.relative(root, source.source)).sort();
    expect(documents).toEqual(["notes/meta.json", "notes/site.html", "notes/talks.yaml", "resume-2008.txt"]);
    const resume = result.sources.find((source) => source.source.endsWith("resume-2008.txt"))!;
    expect(resume.status).toBe("partial");
    expect(resume.reason).toMatch(/usage limit/);
    expect(result.failures.every((failure) => /usage limit/.test(failure.reason))).toBe(true);
    // Deterministic claims survived the model failure.
    const employer = result.tree.employers.find((node) => node.name === "Copperfield Systems");
    expect(employer?.children.some((child) => child.kind === "role" && child.name === "Junior Developer")).toBe(true);
    const skills = JSON.stringify(result.tree);
    for (const skill of ["Perl", "Elixir", "Cloud Practitioner"]) expect(skills).toContain(skill);
    expect(result.sources.find((source) => source.kind === "linkedin")?.status).toBe("ingested");
    expect(result.rules).toEqual({ added: 1, kept: 0, problems: [] });
    const summary = corpusSourceSummary();
    expect(summary.byKind).toMatchObject({ document: 4, linkedin: 1, rule: 1 });
    expect(summary.problems.map((problem) => problem.status)).toContain("partial");
  });

  it("never overwrites an owner's rule on re-crawl", async () => {
    const root = corpus();
    const extract = async (): Promise<ProfileClaim[]> => [];
    await ingestProfileCorpus([root], [], [], extract);
    const [saved] = listApplicantAnswers().filter((answer) => answer.category === PROFILE_RULE_CATEGORY);
    expect(saved?.topic).toBe("ground-truth:employers.md#1");
    // The owner edits the rule; the next crawl keeps their edit.
    const edited = JSON.stringify({ op: "same-employer", names: ["Copperfield", "CF Systems"], as: "Copperfield Systems" });
    saveApplicantAnswer({ topic: saved!.topic, question: saved!.question, answer: edited, category: PROFILE_RULE_CATEGORY, source: "owner" });
    const again = await ingestProfileCorpus([root], [], [], extract);
    expect(again.rules).toEqual({ added: 0, kept: 1, problems: [] });
    const rules = listApplicantAnswers().filter((answer) => answer.category === PROFILE_RULE_CATEGORY);
    expect(rules).toHaveLength(1);
    expect(rules[0]!.answer).toBe(edited);
  });

  it("is incremental: an unchanged document is a cache hit, not a second model call", async () => {
    const root = corpus();
    const extract = vi.fn(async (): Promise<ProfileClaim[]> => []);
    await ingestProfileCorpus([root], [], [], extract);
    const calls = extract.mock.calls.length;
    const again = await ingestProfileCorpus([root], [], [], extract);
    expect(extract.mock.calls.length).toBe(calls);
    expect(again.cacheHits).toBeGreaterThan(0);
    expect(listCorpusSources({ status: "cached" }).length).toBe(again.cacheHits);
  });
});

describe("multi-repo crawl", () => {
  it("finds every repo under a root, skipping node_modules and nested repo folders", async () => {
    gitRepo("code/alpha", { "README.md": "# Alpha\n" }, []);
    gitRepo("code/group/beta", { "README.md": "# Beta\n" }, []);
    gitRepo("code/alpha/node_modules/dep", {}, []);
    fs.mkdirSync(path.join(work, "code/node_modules/x/.git"), { recursive: true });
    const found = (await discoverRepos(path.join(work, "code"))).map((repo) => path.relative(work, repo));
    expect(found).toEqual(["code/alpha", "code/group/beta"]);
  });

  it("imports docs, decision records and the git timeline, counting only the owner's commits by email", async () => {
    const repo = gitRepo(
      "code/ledger",
      {
        "README.md": "# Lantern Ledger\n\nA double-entry ledger service for invented shops.\n",
        "docs/architecture.md": "# Architecture\n\nEvents flow through a queue into Postgres.\n",
        "docs/adr/0002-use-postgres.md": "# 2. Use Postgres instead of MongoDB\n\nWe replaced MongoDB with Postgres for transactions.\n",
      },
      [
        { email: "owner@example.test", date: "2019-03-01" },
        { email: "other@example.test", date: "2020-06-01" },
        { email: "Owner@Example.test", date: "2021-09-01" },
      ],
    );
    expect(isDecisionRecord(path.join(repo, "docs/adr/0002-use-postgres.md"))).toBe(true);
    const timeline = await gitTimeline(repo, ["owner@example.test"]);
    expect(timeline).toEqual({ commits: 3, firstCommit: "2019-03-01", lastCommit: "2021-09-01", authors: 2, ownCommits: 2, ownFirstCommit: "2019-03-01", ownLastCommit: "2021-09-01" });

    const report = await importRepo(repo, { authorEmails: ["owner@example.test"] });
    expect(report.failures).toEqual([]);
    const project = findCareerNode("project", "Lantern Ledger") ?? findCareerNode("project", "ledger");
    expect(project).not.toBeNull();
    expect(project!.attributes).toMatchObject({ commits: 3, ownCommits: 2, firstCommit: "2019-03-01" });
    const passages = listCareerEvidence({ nodeId: project!.id }).map((item) => item.passage);
    expect(passages).toContain("decision record docs/adr/0002-use-postgres.md: # 2. Use Postgres instead of MongoDB");
    expect(passages.some((passage) => passage.startsWith("git log: 3 commits 2019-03-01 – 2021-09-01"))).toBe(true);
    // Emails are matched, never stored.
    expect(JSON.stringify({ project, passages })).not.toContain("example.test");
    expect(report.repoSources).toEqual([expect.objectContaining({ source: repo, kind: "repo", status: "ingested", contentHash: expect.stringMatching(/^[0-9a-f]{40}$/) })]);
  });
});

describe("gap map", () => {
  it("classifies nodes by how well they are known and lists open deep-dive facets", () => {
    const deep = upsertCareerNode({ kind: "project", name: "Deep Project" });
    addCareerEvidence({ nodeId: deep.id }, { sourceKind: "document", source: "/a.md", passage: "one" });
    addCareerEvidence({ nodeId: deep.id }, { sourceKind: "document", source: "/b.md", passage: "two" });
    addCareerEvidence({ nodeId: deep.id }, { sourceKind: "repo", source: "/repo", passage: "three" });
    const thin = upsertCareerNode({ kind: "project", name: "Thin Project" });
    addCareerEvidence({ nodeId: thin.id }, { sourceKind: "document", source: "/a.md", passage: "thin" });
    const confirmed = upsertCareerNode({ kind: "skill", name: "Erlang" });
    addCareerEvidence({ nodeId: confirmed.id }, { sourceKind: "owner", source: "owner", passage: "I ran Erlang in production", ownerConfirmed: true });
    const conflicted = upsertCareerNode({ kind: "employer", name: "Copperfield Systems", attributes: { dateVariants: ["2004 – 2007", "2005 – 2008"] } });
    addCareerEvidence({ nodeId: conflicted.id }, { sourceKind: "document", source: "/a.md", passage: "Copperfield" });
    const bare = upsertCareerNode({ kind: "client", name: "Bare Client" });

    const { summary, nodes, topics } = computeKnowledgeGaps({ topics: ["Erlang", "Thin Project", "Fortran"] });
    const level = (id: number) => nodes.find((node) => node.nodeId === id)?.level;
    expect(level(deep.id)).toBe("verified_deep");
    expect(level(thin.id)).toBe("crawled_thin");
    expect(level(confirmed.id)).toBe("verified_deep");
    expect(level(conflicted.id)).toBe("inferred_needs_confirmation");
    expect(level(bare.id)).toBe("unknown");
    expect(summary.byLevel).toEqual({ verified_deep: 2, crawled_thin: 1, inferred_needs_confirmation: 1, unknown: 1 });
    // Most uncertain first.
    expect(nodes[0]!.nodeId).toBe(bare.id);
    expect(nodes.find((node) => node.nodeId === thin.id)?.missingFacets).toContain("architecture");
    expect(topics.map((topic) => [topic.topic, topic.level])).toEqual([
      ["Erlang", "verified_deep"],
      ["Thin Project", "crawled_thin"],
      ["Fortran", "unknown"],
    ]);

    refreshKnowledgeGaps();
    expect(storedKnowledgeLevels().get(bare.id)?.level).toBe("unknown");
    expect(computeKnowledgeGaps({ levels: ["unknown"] }).nodes.map((node) => node.nodeId)).toEqual([bare.id]);
  });
});

describe("ingestCareerGraph", () => {
  it("crawls a corpus and a repos root in one run, and a re-run changes nothing", async () => {
    write("corpus/resume.md", "## Experience\nPlatform Engineer, Brightwater Labs | 2018 – 2022\n\n## Skills\nGo, Kafka\n");
    gitRepo("code/ledger", { "README.md": "# Lantern Ledger\n\nAn invented ledger.\n" }, [{ email: "owner@example.test", date: "2020-01-01" }]);
    const extract = vi.fn(async (): Promise<ProfileClaim[]> => []);
    const input = { corpus: [path.join(work, "corpus")], reposRoots: [path.join(work, "code")], authorEmails: ["owner@example.test"] };
    const first = await ingestCareerGraph(input, { extract });
    expect(first.failures).toEqual([]);
    expect(first.sources).toMatchObject({ tree: true, repos: 1, corpus: { sources: 1 } });
    expect(findCareerNode("employer", "Brightwater Labs")).not.toBeNull();
    expect(findCareerNode("skill", "Kafka")).not.toBeNull();
    expect(first.gaps.nodes).toBeGreaterThan(0);
    const stats = careerGraphStats();

    const second = await ingestCareerGraph(input, { extract });
    expect(second.failures).toEqual([]);
    expect(second.sources.corpus?.cacheHits).toBe(1);
    expect(careerGraphStats()).toEqual(stats);
    expect(corpusSourceSummary().byKind).toMatchObject({ document: 1, repo: 1 });
  });

  it("reports a repos root with no repositories", async () => {
    fs.mkdirSync(path.join(work, "empty"));
    const report = await ingestCareerGraph({ reposRoots: [path.join(work, "empty")], tree: false, answers: false });
    expect(report.failures).toEqual([{ source: path.join(work, "empty"), reason: "no git repositories found under this folder" }]);
  });
});
