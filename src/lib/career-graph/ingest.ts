// Multi-source ingestion into the Career Knowledge Graph (PANT-2011).
//
// Every source lands in the one graph in src/lib/store/career-graph.ts:
// - the career tree (resumes, profile docs, LinkedIn exports and portfolio
//   sites, already extracted with verbatim passages by
//   src/lib/profile-ingestion/, with the owner's rules applied);
// - the owner's confirmed answers (applicant_answers), attached as owner
//   evidence to the nodes they name;
// - local git repos: README, manifests (package.json, pom.xml, build.gradle,
//   pyproject.toml, requirements.txt, go.mod, Cargo.toml) and the origin URL.
//
// Ingestion only ever adds what a source states. A field a source leaves
// out stays unset; it is never written as "no" or "none", so nothing here
// can turn a gap into a self-disqualifying negative claim. Re-running over
// the same sources changes nothing (every write is an upsert).
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";

import { PROFILE_RULE_CATEGORY } from "../profile-ingestion/overrides.js";
import { readProfile, type ProfileSnapshot } from "../profile-ingestion/profile-store.js";
import { listApplicantAnswers } from "../store/answers.js";
import type { Evidence, ProfileNode } from "../profile-ingestion/tree.js";
import {
  addCareerEvidence,
  findCareerNode,
  linkCareerNodes,
  listCareerNodes,
  upsertCareerNode,
  upsertSkillVersion,
  type CareerAttributes,
  type CareerEvidenceKind,
  type CareerEvidenceStance,
  type CareerNode,
  type CareerNodeKind,
  type EvidenceInput,
} from "../store/career-graph.js";
import type { DbOption } from "../store/gigs.js";
import { foldText, keyTokens } from "../store/text-key.js";
import type { StoredApplicantAnswer } from "../store/types.js";
import { domainsNamed } from "./requirements.js";

const run = promisify(execFile);

export interface CareerIngestReport {
  nodes: number;
  edges: number;
  evidence: number;
  /** Answers that named no node in the graph. Kept as answers; nothing was inferred from them. */
  unlinkedAnswers?: string[];
  /** Each node an answer was written to, and what the answer says about it (PANT-2012). */
  written?: Array<{ topic: string; nodeId: number; kind: CareerNodeKind; name: string; stance: CareerEvidenceStance; created: boolean }>;
  failures: Array<{ source: string; reason: string }>;
}

const emptyReport = (): CareerIngestReport => ({ nodes: 0, edges: 0, evidence: 0, failures: [] });

function sourceKindOf(source: string): CareerEvidenceKind {
  if (/^https?:\/\//i.test(source)) return "site";
  const file = basename(source).toLowerCase();
  if (file === "positions.csv" || file === "skills.csv") return "linkedin";
  return "document";
}

function treeEvidence(evidence: Evidence, ownerConfirmed = false): EvidenceInput {
  return {
    sourceKind: sourceKindOf(evidence.source),
    source: evidence.source,
    passage: evidence.passage,
    offset: evidence.offset,
    documentHash: evidence.documentHash ?? null,
    ownerConfirmed,
  };
}

/** A date range is copied only when the sources (or an owner rule) give exactly one; otherwise every variant is kept. */
function dateAttributes(node: ProfileNode): CareerAttributes {
  if (node.dates.length === 1) {
    const [only] = node.dates;
    return { start: only!.start, end: only!.end };
  }
  if (node.dates.length > 1) {
    return { dateVariants: node.dates.map((d) => `${d.start ?? "?"} – ${d.end ?? "?"}`) };
  }
  return {};
}

const TREE_KIND: Record<ProfileNode["kind"], CareerNodeKind | null> = {
  person: null,
  employer: "employer",
  role: "role",
  client: "client",
  project: "project",
  skill: "skill",
};

const TREE_RELATION = {
  role: "role_at",
  client: "client_of",
  project: "part_of",
} as const;

/**
 * Imports the career tree (readProfile()'s snapshot, owner rules applied)
 * into the graph: employers and their roles, clients, projects and skills
 * become nodes linked to the employer, each with its passages as evidence.
 * Owner rules that changed a node are added as owner-confirmed evidence.
 */
export function importProfileTree(snapshot: Pick<ProfileSnapshot, "tree"> | null, opts: DbOption = {}): CareerIngestReport {
  const report = emptyReport();
  if (!snapshot) return report;

  function put(node: ProfileNode): CareerNode | null {
    const kind = TREE_KIND[node.kind];
    if (!kind) return null;
    const stored = upsertCareerNode({ kind, name: node.name, attributes: dateAttributes(node) }, opts);
    report.nodes++;
    for (const evidence of node.evidence) {
      addCareerEvidence({ nodeId: stored.id }, treeEvidence(evidence), opts);
      report.evidence++;
    }
    for (const dates of node.dates) {
      for (const evidence of dates.evidence) {
        addCareerEvidence({ nodeId: stored.id }, treeEvidence(evidence), opts);
        report.evidence++;
      }
    }
    for (const override of node.overrides ?? []) {
      addCareerEvidence({ nodeId: stored.id }, { sourceKind: "answer", source: `answer:${override.topic}`, passage: override.statement, ownerConfirmed: true }, opts);
      report.evidence++;
    }
    return stored;
  }

  for (const employerNode of snapshot.tree.employers) {
    const employer = put(employerNode);
    if (!employer) continue;
    for (const child of employerNode.children) {
      const stored = put(child);
      if (!stored) continue;
      if (child.kind === "skill") {
        linkCareerNodes({ fromId: employer.id, toId: stored.id, relation: "uses_skill" }, opts);
      } else if (child.kind === "role" || child.kind === "client" || child.kind === "project") {
        linkCareerNodes({ fromId: stored.id, toId: employer.id, relation: TREE_RELATION[child.kind] }, opts);
      } else continue;
      report.edges++;
    }
  }
  for (const node of snapshot.tree.other) put(node);
  return report;
}

const words = (text: string) => new Set(keyTokens(foldText(text)));

/** True when every word of `name` appears in `text` as a whole word, in order-free match. */
function mentions(textWords: Set<string>, name: string): boolean {
  const nameWords = keyTokens(foldText(name));
  return nameWords.length > 0 && nameWords.every((word) => textWords.has(word));
}

// What an owner's answer says, read conservatively: only a plain yes, a
// number, or a statement with no negation and no "related/transferable"
// framing affirms experience. Anything else stays on the node without
// backing it (see backsDirectly()).
const TRANSFER_CUE = /\b(?:transfer\w*|similar|comparable|adjacent|related|equivalent|analogous|closest|not directly|no direct\w*|indirect\w*|instead)\b/;
const NEGATIVE_START = /^(?:no|nope|none|never|not|n\/a|na|0|zero|nothing|i (?:do not|don't|dont|have not|haven't|havent|never|lack))\b/;
const AFFIRM_START = /^(?:yes|yeah|yep|y|true|correct|i (?:do|have|had|did|am|was|led|built|ran|run|used|use|worked|work)\b|\d)/;
const NEGATION = /\b(?:no|not|never|none|don't|dont|haven't|havent|didn't|didnt|without|lack\w*)\b/;

/** Whether an answer affirms, denies, frames transferable experience, or is unclear. */
export function answerStance(answer: string): CareerEvidenceStance {
  const text = answer.normalize("NFKC").toLowerCase().replace(/[\u2018\u2019]/g, "'").trim();
  if (!text) return "unclear";
  if (TRANSFER_CUE.test(text)) return "transferable";
  if (NEGATIVE_START.test(text)) return "denies";
  if (AFFIRM_START.test(text)) return "affirms";
  return NEGATION.test(text) ? "unclear" : "affirms";
}

type AnswerInput = Pick<StoredApplicantAnswer, "topic" | "question" | "answer" | "category">;

/**
 * Attaches answers to the nodes they name, each with its stance. An
 * affirming answer backs a node only when the answer itself names it, or
 * the question names that one node alone: a "Yes" to "Kafka or Pulsar?"
 * claims neither. With `createDomains`, an industry the question names that
 * the graph has no node for gets a domain node, so the answer is kept.
 */
function attachAnswers(
  answers: AnswerInput[],
  sourceKind: "answer" | "owner",
  opts: DbOption & { createDomains?: boolean },
): CareerIngestReport {
  const report: CareerIngestReport = { ...emptyReport(), unlinkedAnswers: [], written: [] };
  for (const answer of answers) {
    if (answer.category === PROFILE_RULE_CATEGORY) continue;
    // Short generic names ("Go", "C") would match too much; a node needs a name of 3+ characters to be matched by mention.
    const nodes = listCareerNodes({}, opts).filter((node) => node.name.trim().length >= 3);
    const questionWords = words(answer.question);
    const answerWords = words(answer.answer);
    const hits = nodes
      .filter((node) => mentions(questionWords, node.name) || mentions(answerWords, node.name))
      .map((node) => ({ node, created: false }));
    if (opts.createDomains) {
      const sameName = (x: string, y: string) => mentions(words(x), y) && mentions(words(y), x);
      for (const { domain, words: named } of domainsNamed([answer.question])) {
        // A question that says "fintech" where the graph has a fintech node is about that node, not also the umbrella domain.
        if (hits.some(({ node }) => [domain, ...named].some((word) => sameName(word, node.name)))) continue;
        const existing = findCareerNode("domain", domain, opts);
        const node = existing ?? upsertCareerNode({ kind: "domain", name: domain }, opts);
        hits.push({ node, created: !existing });
        if (!existing) report.nodes++;
      }
    }
    if (!hits.length) {
      report.unlinkedAnswers!.push(answer.topic);
      continue;
    }
    const stance = answerStance(answer.answer);
    const questionOnlyOne = hits.filter(({ node }) => mentions(questionWords, node.name)).length === 1;
    for (const { node, created } of hits) {
      const nodeStance: CareerEvidenceStance =
        stance === "affirms" && !mentions(answerWords, node.name) && !questionOnlyOne ? "unclear" : stance;
      addCareerEvidence(
        { nodeId: node.id },
        { sourceKind, source: `answer:${answer.topic}`, passage: `${answer.question}\n${answer.answer}`, ownerConfirmed: true, stance: nodeStance },
        opts,
      );
      report.evidence++;
      report.written!.push({ topic: answer.topic, nodeId: node.id, kind: node.kind, name: node.name, stance: nodeStance, created });
    }
  }
  return report;
}

/**
 * Attaches each confirmed answer (except profile rules, which the tree
 * import already applied) as owner-confirmed evidence to every graph node
 * whose name it mentions, with what the answer says about it: only an
 * answer that affirms the node backs it as direct experience. An answer
 * that names no node is reported, not dropped and not interpreted.
 */
export function importApplicantAnswers(answers: StoredApplicantAnswer[], opts: DbOption = {}): CareerIngestReport {
  return attachAnswers(answers, "answer", opts);
}

/**
 * Writes the owner's answer to an open question back to the graph straight
 * away (PANT-2012), as the owner's own statement on every node it names. A
 * "no", or an answer framed around related work, is kept on the node but
 * never backs it, so the requirement keeps its status (cross-knowledge
 * stays cross-knowledge, unknown stays unknown) and the saved answer
 * settles the question. An industry the question names with no node yet
 * gets a domain node, so no answer is left out of the graph.
 */
export function writeBackOwnerAnswer(answer: AnswerInput, opts: DbOption = {}): CareerIngestReport {
  return attachAnswers([answer], "owner", { ...opts, createDomains: true });
}

/** Dependency names that identify a framework or platform worth a skill node. Generic technology names only. */
const KNOWN_DEPENDENCIES: Record<string, string> = {
  next: "Next.js",
  react: "React",
  vue: "Vue",
  svelte: "Svelte",
  "@angular/core": "Angular",
  express: "Express",
  fastify: "Fastify",
  "@nestjs/core": "NestJS",
  electron: "Electron",
  "@tauri-apps/api": "Tauri",
  "react-native": "React Native",
  expo: "Expo",
  "@modelcontextprotocol/sdk": "Model Context Protocol",
  langchain: "LangChain",
  "@langchain/langgraph": "LangGraph",
  langgraph: "LangGraph",
  openai: "OpenAI API",
  "@anthropic-ai/sdk": "Anthropic API",
  ai: "Vercel AI SDK",
  playwright: "Playwright",
  prisma: "Prisma",
  stripe: "Stripe",
  django: "Django",
  flask: "Flask",
  fastapi: "FastAPI",
  "spring-boot-starter-parent": "Spring Boot",
  "spring-boot-starter-web": "Spring Boot",
  "spring-boot": "Spring Boot",
  tokio: "Tokio",
  "github.com/gin-gonic/gin": "Gin",
};

/** Hosts whose URLs in a README or manifest mark a live deployment, with the provider name. */
const DEPLOYMENT_HOSTS: Array<[RegExp, string]> = [
  [/\.vercel\.app$/i, "Vercel"],
  [/\.netlify\.app$/i, "Netlify"],
  [/\.fly\.dev$/i, "Fly.io"],
  [/\.herokuapp\.com$/i, "Heroku"],
  [/\.pages\.dev$/i, "Cloudflare Pages"],
  [/\.github\.io$/i, "GitHub Pages"],
  [/^apps\.apple\.com$/i, "Apple App Store"],
  [/^play\.google\.com$/i, "Google Play"],
  [/^chromewebstore\.google\.com$|^chrome\.google\.com$/i, "Chrome Web Store"],
  [/^chatgpt\.com$|^chat\.openai\.com$/i, "ChatGPT"],
  [/^www\.npmjs\.com$/i, "npm"],
  [/^pypi\.org$/i, "PyPI"],
  [/^smithery\.ai$/i, "Smithery"],
];

type RepoFinding = { kind: "skill"; name: string; version?: string; passage: string; source: string } | { kind: "deployment"; url: string; provider: string; passage: string; source: string };

async function readIfPresent(path: string, maxBytes = 512 * 1024): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/** The manifest line that names `token`, for verbatim evidence. */
function lineWith(text: string, token: string): string | null {
  return text.split(/\r?\n/).find((line) => line.includes(token))?.trim() || null;
}

function cleanVersion(raw: string | undefined): string | undefined {
  const match = raw?.match(/\d+(?:\.\d+){0,2}/);
  return match?.[0];
}

function packageJsonFindings(text: string, source: string): { name?: string; homepage?: string; description?: string; findings: RepoFinding[] } {
  const findings: RepoFinding[] = [];
  let json: { name?: unknown; homepage?: unknown; description?: unknown; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  try {
    json = JSON.parse(text);
  } catch {
    return { findings };
  }
  const deps = { ...(json.devDependencies ?? {}), ...(json.dependencies ?? {}) };
  const typescript = "typescript" in deps;
  const languagePassage = lineWith(text, typescript ? '"typescript"' : '"name"');
  if (languagePassage) findings.push({ kind: "skill", name: typescript ? "TypeScript" : "JavaScript", version: typescript ? cleanVersion(deps.typescript) : undefined, passage: languagePassage, source });
  for (const [dep, range] of Object.entries(deps)) {
    const skill = KNOWN_DEPENDENCIES[dep];
    const passage = skill ? lineWith(text, `"${dep}"`) : null;
    if (skill && passage) findings.push({ kind: "skill", name: skill, version: cleanVersion(range), passage, source });
  }
  return {
    name: typeof json.name === "string" ? json.name : undefined,
    homepage: typeof json.homepage === "string" ? json.homepage : undefined,
    description: typeof json.description === "string" ? json.description : undefined,
    findings,
  };
}

function pomFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const javaLine = lineWith(text, "<java.version>") ?? lineWith(text, "<maven.compiler.source>") ?? lineWith(text, "<artifactId>");
  if (javaLine) findings.push({ kind: "skill", name: "Java", version: cleanVersion(/<(?:java\.version|maven\.compiler\.source)>([^<]+)</.exec(text)?.[1]), passage: javaLine, source });
  const parent = /<parent>[\s\S]*?<artifactId>spring-boot-starter-parent<\/artifactId>\s*<version>([^<]+)<\/version>/.exec(text);
  const springLine = lineWith(text, "spring-boot");
  if (springLine) findings.push({ kind: "skill", name: "Spring Boot", version: cleanVersion(parent?.[1]), passage: parent ? lineWith(text, `<version>${parent[1]}</version>`) ?? springLine : springLine, source });
  return findings;
}

function gradleFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const kotlin = source.endsWith(".kts") || /kotlin\(|org\.jetbrains\.kotlin/.test(text);
  const langLine = lineWith(text, kotlin ? "kotlin" : "java") ?? lineWith(text, "plugins");
  if (langLine) findings.push({ kind: "skill", name: kotlin ? "Kotlin" : "Java", passage: langLine, source });
  const spring = /org\.springframework\.boot['"]?\)?\s*version\s*['"]([^'"]+)['"]/.exec(text);
  const springLine = lineWith(text, "org.springframework.boot");
  if (springLine) findings.push({ kind: "skill", name: "Spring Boot", version: cleanVersion(spring?.[1]), passage: springLine, source });
  return findings;
}

function pythonFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const first = text.split(/\r?\n/).find((line) => line.trim())?.trim();
  if (first) findings.push({ kind: "skill", name: "Python", version: cleanVersion(/python_requires\s*=\s*["']([^"']+)|requires-python\s*=\s*["']([^"']+)/.exec(text)?.slice(1).find(Boolean)), passage: first, source });
  for (const [dep, skill] of Object.entries(KNOWN_DEPENDENCIES)) {
    const line = text.split(/\r?\n/).find((l) => new RegExp(`^\\s*["']?${dep.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?:[\\s=<>~!\\[;"']|$)`, "i").test(l));
    if (line) findings.push({ kind: "skill", name: skill, version: cleanVersion(line.split(/[=<>~]=?/)[1]), passage: line.trim(), source });
  }
  return findings;
}

function goFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const goLine = text.split(/\r?\n/).find((line) => /^go \d/.test(line));
  if (goLine) findings.push({ kind: "skill", name: "Go", version: cleanVersion(goLine), passage: goLine.trim(), source });
  for (const [dep, skill] of Object.entries(KNOWN_DEPENDENCIES)) {
    const line = lineWith(text, dep + " ");
    if (dep.includes("/") && line) findings.push({ kind: "skill", name: skill, version: cleanVersion(line.split(" ").pop()), passage: line, source });
  }
  return findings;
}

function cargoFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const pkg = lineWith(text, "[package]");
  if (pkg) findings.push({ kind: "skill", name: "Rust", passage: pkg, source });
  for (const [dep, skill] of Object.entries(KNOWN_DEPENDENCIES)) {
    const line = text.split(/\r?\n/).find((l) => l.startsWith(`${dep} =`) || l.startsWith(`${dep}=`));
    if (line) findings.push({ kind: "skill", name: skill, version: cleanVersion(line), passage: line.trim(), source });
  }
  return findings;
}

function deploymentFindings(text: string, source: string): RepoFinding[] {
  const findings: RepoFinding[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/[^\s)<>"'\]]+/g)) {
    const url = match[0].replace(/[.,;:]+$/, "");
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    const provider = DEPLOYMENT_HOSTS.find(([pattern]) => pattern.test(host))?.[1];
    if (!provider || seen.has(url)) continue;
    seen.add(url);
    findings.push({ kind: "deployment", url, provider, passage: lineWith(text, url) ?? url, source });
  }
  return findings;
}

/** The README's first prose paragraph (no heading, badge or HTML line), used as the project summary. */
function readmeSummary(text: string): string | null {
  const paragraphs = text.split(/\r?\n\s*\r?\n/).map((p) => p.trim());
  const prose = paragraphs.find((p) => p && !/^(#|!\[|\[!\[|<|```|---|\|)/.test(p));
  return prose ? prose.replace(/\s+/g, " ").slice(0, 600) : null;
}

/**
 * Imports one local git repository as a project node: summary from the
 * README, skills (with versions) from its manifests, deployments from
 * known hosting/store URLs in the README or `homepage`, and the origin URL.
 * Each finding carries the exact manifest or README line as evidence.
 */
export async function importRepo(repoPath: string, opts: DbOption & { name?: string } = {}): Promise<CareerIngestReport> {
  const report = emptyReport();
  const root = resolve(repoPath);
  try {
    if (!(await stat(root)).isDirectory()) throw new Error("not a directory");
  } catch {
    report.failures.push({ source: root, reason: "not a readable directory" });
    return report;
  }

  const findings: RepoFinding[] = [];
  let projectName = opts.name;
  let summary: string | null = null;
  let homepage: string | undefined;

  let readme: string | null = null;
  let readmeSource = "";
  for (const candidate of ["README.md", "readme.md", "Readme.md", "README.markdown", "README.txt", "README"]) {
    readme = await readIfPresent(join(root, candidate));
    if (readme !== null) {
      readmeSource = join(root, candidate);
      break;
    }
  }

  const pkgPath = join(root, "package.json");
  const pkg = await readIfPresent(pkgPath);
  if (pkg !== null) {
    const parsed = packageJsonFindings(pkg, pkgPath);
    findings.push(...parsed.findings);
    projectName ??= parsed.name;
    homepage = parsed.homepage;
    summary = parsed.description ?? null;
  }
  const manifests: Array<[string, (text: string, source: string) => RepoFinding[]]> = [
    ["pom.xml", pomFindings],
    ["build.gradle", gradleFindings],
    ["build.gradle.kts", gradleFindings],
    ["pyproject.toml", pythonFindings],
    ["requirements.txt", pythonFindings],
    ["go.mod", goFindings],
    ["Cargo.toml", cargoFindings],
  ];
  for (const [file, parse] of manifests) {
    const text = await readIfPresent(join(root, file));
    if (text !== null) findings.push(...parse(text, join(root, file)));
  }
  if (readme !== null) {
    summary = readmeSummary(readme) ?? summary;
    findings.push(...deploymentFindings(readme, readmeSource));
  }
  if (homepage && pkg !== null) findings.push(...deploymentFindings(lineWith(pkg, homepage) ?? homepage, pkgPath));

  let origin: string | null = null;
  try {
    origin = (await run("git", ["-C", root, "config", "--get", "remote.origin.url"], { timeout: 10_000 })).stdout.trim() || null;
    // Never store credentials embedded in a remote URL.
    if (origin) origin = origin.replace(/\/\/[^@/]+@/, "//");
  } catch {
    origin = null;
  }

  projectName ??= basename(root);
  const project = upsertCareerNode({ kind: "project", name: projectName, summary, attributes: { repo: origin, path: root } }, opts);
  report.nodes++;
  if (summary && readme !== null && readme.replace(/\s+/g, " ").includes(summary)) {
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: readmeSource, passage: summary }, opts);
    report.evidence++;
  } else if (pkg !== null && summary) {
    const line = lineWith(pkg, '"description"');
    if (line) {
      addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: pkgPath, passage: line }, opts);
      report.evidence++;
    }
  }
  if (origin) {
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: root, passage: `remote.origin.url ${origin}` }, opts);
    report.evidence++;
  }

  const seenSkills = new Set<string>();
  for (const finding of findings) {
    if (finding.kind === "skill") {
      const skill = upsertCareerNode({ kind: "skill", name: finding.name }, opts);
      if (!seenSkills.has(skill.key)) {
        seenSkills.add(skill.key);
        report.nodes++;
      }
      const edge = linkCareerNodes({ fromId: project.id, toId: skill.id, relation: "uses_skill" }, opts);
      report.edges++;
      addCareerEvidence({ edgeId: edge.id }, { sourceKind: "repo", source: finding.source, passage: finding.passage }, opts);
      report.evidence++;
      if (finding.version) {
        const version = upsertSkillVersion({ skillId: skill.id, version: finding.version, note: `used in ${projectName}` }, opts);
        addCareerEvidence({ versionId: version.id }, { sourceKind: "repo", source: finding.source, passage: finding.passage }, opts);
        report.evidence++;
      }
    } else {
      const deployment = upsertCareerNode({ kind: "deployment", name: finding.url, attributes: { url: finding.url, provider: finding.provider } }, opts);
      report.nodes++;
      linkCareerNodes({ fromId: project.id, toId: deployment.id, relation: "deployed_as" }, opts);
      report.edges++;
      addCareerEvidence({ nodeId: deployment.id }, { sourceKind: "repo", source: finding.source, passage: finding.passage }, opts);
      report.evidence++;
    }
  }
  return report;
}

/** Sums reports from several sources into one. */
export function mergeIngestReports(reports: CareerIngestReport[]): CareerIngestReport {
  const total: CareerIngestReport = emptyReport();
  for (const report of reports) {
    total.nodes += report.nodes;
    total.edges += report.edges;
    total.evidence += report.evidence;
    total.failures.push(...report.failures);
    if (report.unlinkedAnswers) total.unlinkedAnswers = [...(total.unlinkedAnswers ?? []), ...report.unlinkedAnswers];
  }
  return total;
}

/**
 * Runs every source into the graph: the career tree (when one has been
 * imported with `npm run profile:ingest`), each local repo, then the
 * owner's answers (last, so they can attach to nodes the other sources
 * created). Safe to re-run; it only adds.
 */
export async function ingestCareerGraph(
  input: { repos?: string[]; tree?: boolean; answers?: boolean } = {},
  opts: DbOption = {},
): Promise<CareerIngestReport & { sources: { tree: boolean; repos: number; answers: number } }> {
  const reports: CareerIngestReport[] = [];
  let treeFound = false;
  if (input.tree !== false) {
    const snapshot = await readProfile(opts);
    treeFound = snapshot !== null;
    reports.push(importProfileTree(snapshot, opts));
  }
  for (const repo of input.repos ?? []) reports.push(await importRepo(repo, opts));
  let answerCount = 0;
  if (input.answers !== false) {
    const answers = listApplicantAnswers(opts);
    answerCount = answers.filter((answer) => answer.category !== PROFILE_RULE_CATEGORY).length;
    reports.push(importApplicantAnswers(answers, opts));
  }
  return { ...mergeIngestReports(reports), sources: { tree: treeFound, repos: input.repos?.length ?? 0, answers: answerCount } };
}
