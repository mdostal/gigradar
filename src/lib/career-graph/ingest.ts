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
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { ingestProfileCorpus } from "../profile-ingestion/corpus.js";
import { PROFILE_RULE_CATEGORY } from "../profile-ingestion/overrides.js";
import { recordCorpusSources, type CorpusSourceInput } from "../store/corpus-sources.js";
import { refreshKnowledgeGaps } from "./gaps.js";
import { readProfile, type ProfileSnapshot } from "../profile-ingestion/profile-store.js";
import { listApplicantAnswers } from "../store/answers.js";
import type { Evidence, ProfileNode } from "../profile-ingestion/tree.js";
import { LINKEDIN_FILES } from "../profile-ingestion/deterministic.js";
import {
  addCareerEvidence,
  findCareerNode,
  linkCareerNodes,
  listCareerEdges,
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
  /** Registry rows for the repos this report read. */
  repoSources?: CorpusSourceInput[];
  failures: Array<{ source: string; reason: string }>;
}

const emptyReport = (): CareerIngestReport => ({ nodes: 0, edges: 0, evidence: 0, failures: [] });

function sourceKindOf(source: string): CareerEvidenceKind {
  if (/^https?:\/\//i.test(source)) return "site";
  const file = basename(source).toLowerCase();
  if (file in LINKEDIN_FILES) return "linkedin";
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

// What an owner's answer says, read conservatively (PANT-2012). "affirms" is
// an allowlist of whole answer shapes, never a prefix plus a blocklist:
//   - a plain yes, alone or followed by a duration, a context phrase ("at a
//     clinic network"), an experience clause, or a short phrase naming the
//     asked node ("Yes, Kafka");
//   - a duration ("4 years", "over two years running it");
//   - "I (have|'ve|had) <experience verb> <object>", where the object is a
//     pronoun ("it", "them") or names one of the nodes the answer is about.
// A bare "I have" / "I do", a bare number ("3", "1 day", "3/10"), and any
// answer containing a hedge, a negation or a zero word ("zero", "yet to",
// "nothing") are never "affirms". Anything unrecognised is "unclear": it
// stays on the node without backing it (see backsDirectly()), so a wrong
// guess costs one more question to the owner, never an invented claim.
const TRANSFER_CUE = /\b(?:transfer\w*|similar|comparable|adjacent|related|equivalent|analogous|closest|not directly|no direct\w*|indirect\w*|instead)\b/;
const NEGATIVE_START = /^(?:no|nope|none|never|not|n\/a|na|0|zero|nothing|i (?:do not|don't|dont|have not|haven't|havent|never|lack))\b/;
const NEGATION = /\b(?:no|not|never|none|don't|dont|haven't|havent|didn't|didnt|can't|cant|cannot|without|lack\w*)\b/;
const ZERO = /\b(?:0|zero|nothing|nil|yet to|not yet)\b/;
// Words that turn a would-be "yes" into a qualified or second-hand one.
const HEDGE = /\b(?:little|limited|minimal\w*|barely|hardly|scarcely|slight\w*|only|just|mostly|mainly|somewhat|basic|basics|exposure|read|reading|learning|studying|plan\w*|wish|hope|would|could|might|afraid|tutorials?|course|courses|hobby|toy|briefly|once|heard|know of|aware|familiar|meaning|try|trying|tried|look|looked|docs|documentation|friends?|colleagues?|team|teammates?|coworkers?|competitor|next to|around it|watched|seen|saw|weekend|side project|ago)\b/;
const YES = "(?:yes|yeah|yep|yup|y|true|correct|absolutely|definitely|certainly|of course|indeed)";
const NUMBER = "(?:\\d+(?:\\.\\d+)?\\+?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|several|many)";
const DURATION = `(?:(?:over|more than|about|around|almost|nearly|roughly|approximately|at least) )?${NUMBER} ?\\+? (?:years?|yrs?|months?)`;
const DURATION_TAIL = "(?: (?:of|with|at|in|on|across|running|using|building|operating|managing|maintaining|developing|working|leading|shipping)\\b.*)?";
const EXP_VERB = "(?:led|lead|built|ran|run|used|use|worked|work|managed|shipped|designed|owned|maintained|operated|deployed|architected|implemented|developed|administered|configured|programmed|wrote|written|migrated|scaled|tuned|integrated|launched|delivered|had (?:hands-on |professional )?experience|experience)";
const EXP_CLAUSE = new RegExp(
  `^(?:i(?: have|'ve| had| did| do)? |i've )(?:(?:professionally|extensively|personally|directly|regularly|daily|also|actively|hands-on) )?${EXP_VERB}(?: (?:with|on|in|for))? (.+)$`,
);
const PRONOUN_OBJECT = /^(?:it|this|that|them|these|those|both|each|all of them|the same)\b/;
const CONTEXT_PHRASE = /^(?:at|in|for|with|on|across|since|during|while|through|as)\b/;
const ATTACHED = new RegExp(`^${YES}(?:\\s*[,.!;:\\u2013\\u2014-]\\s*|\\s+)(.+)$`);

/** True when an experience clause's object is a pronoun or names one of `subjects`. */
function clauseAffirms(clause: string, subjects: readonly string[]): boolean {
  const match = EXP_CLAUSE.exec(clause);
  if (!match) return false;
  // The object runs up to a trailing context phrase: "Pulsar at Acme for 3 years" -> "Pulsar".
  const object = (match[1] ?? "").split(/ (?:at|for|in|on|across|since|during|over|while|as)\b/)[0] ?? "";
  if (PRONOUN_OBJECT.test(object)) return true;
  const objectWords = words(object);
  return subjects.some((name) => mentions(objectWords, name));
}

/**
 * Whether an answer affirms, denies, frames transferable experience, or is
 * unclear (the default). `subjects` are the names of the nodes the answer
 * is about; an experience clause affirms only when its object is a pronoun
 * or names one of them ("I used a competitor" affirms nothing).
 */
export function answerStance(answer: string, subjects: readonly string[] = []): CareerEvidenceStance {
  const text = answer
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!\s]+$/, "");
  if (!text) return "unclear";
  if (TRANSFER_CUE.test(text)) return "transferable";
  if (NEGATIVE_START.test(text)) return "denies";
  if (HEDGE.test(text) || NEGATION.test(text) || ZERO.test(text)) return "unclear";
  return affirmingShape(text, subjects) ? "affirms" : "unclear";
}

function affirmingShape(text: string, subjects: readonly string[]): boolean {
  if (new RegExp(`^${YES}$`).test(text)) return true;
  if (new RegExp(`^${DURATION}${DURATION_TAIL}$`).test(text)) return true;
  if (clauseAffirms(text, subjects)) return true;
  const attached = ATTACHED.exec(text);
  if (!attached) return false;
  const rest = attached[1] ?? "";
  if (new RegExp(`^${DURATION}${DURATION_TAIL}$`).test(rest)) return true;
  if (CONTEXT_PHRASE.test(rest)) return true;
  if (clauseAffirms(rest, subjects)) return true;
  // "Yes, Kafka": a short phrase that names a node the answer is about.
  const restWords = words(rest);
  return rest.split(" ").length <= 4 && subjects.some((name) => mentions(restWords, name));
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
    const stance = answerStance(answer.answer, hits.map(({ node }) => node.name));
    const questionOnlyOne = hits.filter(({ node }) => mentions(questionWords, node.name)).length === 1;
    const namedInAnswer = hits.filter(({ node }) => mentions(answerWords, node.name)).map(({ node }) => node);
    for (const { node, created } of hits) {
      const nodeStance = nodeStanceFor(node, stance, {
        namedInAnswer,
        answerNamesIt: mentions(answerWords, node.name),
        questionOnlyOne,
        opts,
      });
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
 * What one answer says about one node it touches. An answer that names
 * other nodes and not this one is about those, never an affirmation of this
 * one ("Just Kafka" to "Describe your Pulsar experience"): it is
 * `transferable` when one of them is the source of a cross-knowledge edge to
 * this node, otherwise `unclear`. A bare "Yes" to a question naming several
 * nodes claims none of them.
 */
function nodeStanceFor(
  node: CareerNode,
  stance: CareerEvidenceStance,
  ctx: { namedInAnswer: CareerNode[]; answerNamesIt: boolean; questionOnlyOne: boolean; opts: DbOption },
): CareerEvidenceStance {
  if (ctx.answerNamesIt || (stance !== "affirms" && stance !== "unclear")) return stance;
  const others = ctx.namedInAnswer.filter((other) => other.id !== node.id);
  if (others.length) {
    const adjacent = listCareerEdges({ nodeId: node.id, relation: "cross_knowledge" }, ctx.opts).some(
      (edge) => edge.toId === node.id && others.some((other) => other.id === edge.fromId),
    );
    return adjacent ? "transferable" : "unclear";
  }
  return stance === "affirms" && !ctx.questionOnlyOne ? "unclear" : stance;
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

/** Folders a repo search never descends into. */
const SKIP_DIRECTORIES = new Set(["node_modules", "vendor", "dist", "build", "target", ".venv", "venv", "__pycache__"]);

/**
 * Every git repository under `root` (a folder holding `.git`), up to
 * `maxDepth` levels down. A repository's own subfolders are not searched
 * (submodules are their own repos only when listed directly).
 */
export async function discoverRepos(root: string, maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === ".git")) {
      found.push(dir);
      return;
    }
    if (depth >= maxDepth) return;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith(".") && !SKIP_DIRECTORIES.has(entry.name)) await walk(join(dir, entry.name), depth + 1);
    }
  }
  await walk(resolve(root), 0);
  return found;
}

/** Markdown files under a repo's docs folders (and ADR folders), at most `limit`. */
async function repoDocs(root: string, limit = 60): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string, depth: number) {
    if (files.length >= limit || depth > 3) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= limit) return;
      if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)) await walk(path, depth + 1);
      else if (entry.isFile() && /\.(?:md|markdown|mdx)$/i.test(entry.name)) files.push(path);
    }
  }
  for (const folder of ["docs", "doc", "adr", "adrs", "architecture"]) await walk(join(root, folder), 0);
  for (const file of ["ARCHITECTURE.md", "DESIGN.md", "CHANGELOG.md"]) {
    if ((await readIfPresent(join(root, file))) !== null && files.length < limit) files.push(join(root, file));
  }
  return files;
}

/** True for an architecture decision record: a file under an adr/decisions folder or named like "0007-use-postgres.md". */
export function isDecisionRecord(path: string): boolean {
  return /(?:^|[\\/])(?:adrs?|decisions)[\\/]/i.test(path) || /^\d{3,4}[-_]/.test(basename(path));
}

/** The first heading of a markdown document, as written. */
function firstHeading(text: string): string | null {
  return text.split(/\r?\n/).find((line) => /^#{1,3}\s+\S/.test(line))?.trim() ?? null;
}

export interface GitTimeline {
  commits: number;
  firstCommit: string;
  lastCommit: string;
  authors: number;
  /** Set when author emails were given: the commits those authors made. */
  ownCommits?: number;
  ownFirstCommit?: string;
  ownLastCommit?: string;
}

/**
 * The repo's commit timeline from `git log` (no merges): commit count,
 * first and last commit dates, how many distinct authors. Given the
 * owner's author emails (config or CLI, never hardcoded), also their own
 * commits and span. Emails are matched, never stored.
 */
export async function gitTimeline(root: string, authorEmails: readonly string[] = []): Promise<GitTimeline | null> {
  let out: string;
  try {
    out = (await run("git", ["-C", root, "log", "--no-merges", "--format=%aI%x09%ae"], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch {
    return null;
  }
  const rows = out.split("\n").filter(Boolean).map((line) => {
    const [date, email] = line.split("\t");
    return { date: date!.slice(0, 10), email: (email ?? "").toLowerCase() };
  });
  if (!rows.length) return null;
  const dates = rows.map((row) => row.date).sort();
  const timeline: GitTimeline = { commits: rows.length, firstCommit: dates[0]!, lastCommit: dates[dates.length - 1]!, authors: new Set(rows.map((row) => row.email)).size };
  if (authorEmails.length) {
    const own = new Set(authorEmails.map((email) => email.trim().toLowerCase()));
    const mine = rows.filter((row) => own.has(row.email)).map((row) => row.date).sort();
    timeline.ownCommits = mine.length;
    if (mine.length) {
      timeline.ownFirstCommit = mine[0];
      timeline.ownLastCommit = mine[mine.length - 1];
    }
  }
  return timeline;
}

/**
 * Imports one local git repository as a project node: summary from the
 * README, skills (with versions) from its manifests, deployments from
 * known hosting/store URLs in the README or `homepage`, and the origin URL.
 * Each finding carries the exact manifest or README line as evidence.
 */
export async function importRepo(repoPath: string, opts: DbOption & { name?: string; authorEmails?: readonly string[] } = {}): Promise<CareerIngestReport> {
  const report = emptyReport();
  const root = resolve(repoPath);
  try {
    if (!(await stat(root)).isDirectory()) throw new Error("not a directory");
  } catch {
    report.failures.push({ source: root, reason: "not a readable directory" });
    report.repoSources = [{ source: root, kind: "repo", status: "failed", reason: "not a readable directory" }];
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

  const docs = await repoDocs(root);
  const docTexts: Array<{ path: string; text: string }> = [];
  for (const path of docs) {
    const text = await readIfPresent(path);
    if (text === null) continue;
    docTexts.push({ path, text });
    findings.push(...deploymentFindings(text, path));
  }
  const timeline = await gitTimeline(root, opts.authorEmails);
  let head: string | null = null;
  try {
    head = (await run("git", ["-C", root, "rev-parse", "HEAD"], { timeout: 10_000 })).stdout.trim() || null;
  } catch {
    head = null;
  }

  projectName ??= basename(root);
  const attributes: CareerAttributes = { repo: origin, path: root };
  if (timeline) {
    attributes.commits = timeline.commits;
    attributes.firstCommit = timeline.firstCommit;
    attributes.lastCommit = timeline.lastCommit;
    attributes.authors = timeline.authors;
    if (timeline.ownCommits !== undefined) attributes.ownCommits = timeline.ownCommits;
    if (timeline.ownFirstCommit) attributes.ownFirstCommit = timeline.ownFirstCommit;
    if (timeline.ownLastCommit) attributes.ownLastCommit = timeline.ownLastCommit;
  }
  const project = upsertCareerNode({ kind: "project", name: projectName, summary, attributes }, opts);
  report.nodes++;
  if (timeline) {
    const own = timeline.ownCommits !== undefined ? `; ${timeline.ownCommits} by the owner${timeline.ownFirstCommit ? ` ${timeline.ownFirstCommit} – ${timeline.ownLastCommit}` : ""}` : "";
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: `${root} (git log)`, passage: `git log: ${timeline.commits} commits ${timeline.firstCommit} – ${timeline.lastCommit}, ${timeline.authors} authors${own}` }, opts);
    report.evidence++;
  }
  // Architecture docs and decision records: their headings (and a doc's first paragraph) as evidence for the project.
  for (const { path, text } of docTexts) {
    const heading = firstHeading(text);
    const passage = isDecisionRecord(path) ? heading : readmeSummary(text) && text.replace(/\s+/g, " ").includes(readmeSummary(text)!) ? readmeSummary(text) : heading;
    if (!passage) continue;
    addCareerEvidence({ nodeId: project.id }, { sourceKind: "repo", source: path, passage: isDecisionRecord(path) ? `decision record ${relative(root, path)}: ${passage}` : passage }, opts);
    report.evidence++;
  }
  report.repoSources = [{ source: root, kind: "repo", status: "ingested", contentHash: head, modifiedAt: timeline?.lastCommit ?? null, claims: findings.length + docTexts.length + (timeline ? 1 : 0) }];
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
    if (report.repoSources) total.repoSources = [...(total.repoSources ?? []), ...report.repoSources];
  }
  return total;
}

export interface CareerGraphIngestInput {
  /** Corpus folders or files (resumes, notes, writings, exports); crawled with `profile:ingest`'s pipeline first. */
  corpus?: string[];
  /** Public sites to crawl into the corpus. */
  sites?: string[];
  /** Feed URLs (RSS/Atom) whose articles join the corpus. */
  feeds?: string[];
  /** LinkedIn export folders. */
  linkedin?: string[];
  /** Local git repositories. */
  repos?: string[];
  /** Folders searched for git repositories (each repo found is imported). */
  reposRoots?: string[];
  /** The owner's git author emails, to tell their commits from others'. */
  authorEmails?: string[];
  tree?: boolean;
  answers?: boolean;
}

/**
 * Runs every source into the graph, in one idempotent command meant to
 * run before any interview: the corpus (files, LinkedIn, sites, feeds,
 * ground-truth rules) is crawled into the career tree, the tree is
 * imported, every repo given or found under a root is imported, then the
 * owner's answers (last, so they can attach to nodes the other sources
 * created). Finally the gap and confidence map is refreshed. Safe to
 * re-run: unchanged documents are cache hits and every write is an upsert.
 */
export async function ingestCareerGraph(
  input: CareerGraphIngestInput = {},
  opts: DbOption & { extract?: Parameters<typeof ingestProfileCorpus>[3] } = {},
): Promise<CareerIngestReport & { sources: { tree: boolean; repos: number; answers: number; corpus?: CorpusRunSummary }; gaps: ReturnType<typeof refreshKnowledgeGaps>["summary"] }> {
  const db: DbOption = opts.db ? { db: opts.db } : {};
  const reports: CareerIngestReport[] = [];
  let corpus: CorpusRunSummary | undefined;
  if (input.corpus?.length || input.sites?.length || input.feeds?.length || input.linkedin?.length) {
    const result = await ingestProfileCorpus(input.corpus ?? [], input.sites ?? [], input.linkedin ?? [], opts.extract, { ...db, feeds: input.feeds });
    const byStatus: Record<string, number> = {};
    for (const source of result.sources) byStatus[source.status] = (byStatus[source.status] ?? 0) + 1;
    corpus = { sources: result.sources.length, byStatus, cacheHits: result.cacheHits, rules: result.rules };
    reports.push({ ...emptyReport(), failures: result.failures.map(({ source, stage, reason }) => ({ source, reason: `${stage}: ${reason}` })) });
  }
  let treeFound = false;
  if (input.tree !== false) {
    const snapshot = await readProfile(db);
    treeFound = snapshot !== null;
    reports.push(importProfileTree(snapshot, db));
  }
  const repos = [...(input.repos ?? [])];
  for (const root of input.reposRoots ?? []) {
    const found = await discoverRepos(root);
    if (!found.length) reports.push({ ...emptyReport(), failures: [{ source: resolve(root), reason: "no git repositories found under this folder" }] });
    repos.push(...found);
  }
  const uniqueRepos = [...new Set(repos.map((repo) => resolve(repo)))];
  for (const repo of uniqueRepos) reports.push(await importRepo(repo, { ...db, authorEmails: input.authorEmails }));
  let answerCount = 0;
  if (input.answers !== false) {
    const answers = listApplicantAnswers(db);
    answerCount = answers.filter((answer) => answer.category !== PROFILE_RULE_CATEGORY).length;
    reports.push(importApplicantAnswers(answers, db));
  }
  const merged = mergeIngestReports(reports);
  if (merged.repoSources) recordCorpusSources(merged.repoSources, db);
  const { repoSources: _repoSources, ...report } = merged;
  const gaps = refreshKnowledgeGaps(db).summary;
  return { ...report, sources: { tree: treeFound, repos: uniqueRepos.length, answers: answerCount, ...(corpus ? { corpus } : {}) }, gaps };
}

export interface CorpusRunSummary {
  sources: number;
  byStatus: Record<string, number>;
  cacheHits: number;
  rules: { added: number; kept: number; problems: string[] };
}
