// The tailored resume engine (PANT-2013): a resume written for one listing
// from the career knowledge graph, instead of a stored PDF picked by role.
//
// It is deterministic and makes no model call. The listing's requirements
// are matched to the graph (careerGraphRequirements()); the work that backs
// them is ranked; and every line of the resume is assembled only from
// strings that occur verbatim in a graph fact: a node's name, its dates, a
// skill's versions, a deployment's URL, a sentence of a node's evidence, or
// the owner's rationale on a cross-knowledge edge. Header lines come from
// the owner's profile. Experience bullets come first from the owner's own
// base resume, the one the resume rules pick for the listing (PANT-2816),
// quoted as written; the graph's evidence fills in after them.
//
// Every line then goes through the same grounding review as a draft
// (reviewGrounding()). A resume with any unsourced sentence, any
// self-disqualifying negative or any placeholder is stored as `blocked`
// and is never attached to an application. Unknowns (requirements the
// graph holds nothing on) are left out: never claimed, never stated as a lack.
// A resume that passes the review but holds too little work (fewer than two
// recent employers with two accomplishment bullets each) is stored as
// `sparse` and is not sent either: the stored base resume goes instead.
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import {
  careerGraphRequirements,
  careerGraphSummary,
  crossKnowledgeSourceText,
  type RequirementEvidence,
} from "../career-graph/requirements.js";
import { hasUnresolvedPlaceholder, isSelfDisqualifyingNegativeClaim, reviewGrounding } from "../content/review.js";
import { splitSentences } from "../content/retrieval.js";
import {
  backsDirectly,
  getCareerNode,
  listCareerEdges,
  listCareerEvidence,
  listCareerNodes,
  listSkillVersions,
  type CareerEdge,
  type CareerNode,
} from "../store/career-graph.js";
import { getDb } from "../store/db.js";
import { getGig, resolveGigKey, type DbOption } from "../store/gigs.js";
import { getDefaultDataDir } from "../store/path.js";
import { foldText, keyTokens } from "../store/text-key.js";
import {
  getTailoredResume,
  getTailoredResumePdf,
  saveTailoredResume,
  type TailoredResumeCitation,
  type TailoredResumeRecord,
} from "../store/tailored-resumes.js";
import {
  renderResumeMarkdown,
  renderResumePdf,
  RESUME_TEMPLATES,
  type ResumeDocument,
  type ResumeEntry,
  type ResumeLine,
  type ResumeSection,
  type ResumeTemplate,
} from "./resume-render.js";
import { csvProseCells, isCasualAside, isResumeSafe, isSubstantiveBullet, resumeHygieneIssues, stripBlockquote } from "./resume-hygiene.js";
import { employerBullets, type BaseResume } from "./base-resume.js";

/** The owner's own header facts, from config (`profile.name`, `applyProfile`). */
export interface ResumeHeader {
  name: string;
  headline?: string;
  email?: string;
  phone?: string;
  linkedInUrl?: string;
  links?: string[];
  /** `static` always opens on `headline`; otherwise a career title that fits the listing better replaces it (PANT-2816). */
  headlineMode?: "static" | "aligned";
}

/**
 * The resume header from the raw (unresolved) config document: `profile.name`
 * and `applyProfile`'s headline, email, phone and LinkedIn URL. A value that
 * is an `env:` reference is left out, never resolved.
 */
export function resumeHeaderFromConfig(raw: unknown): ResumeHeader {
  const doc = (raw ?? {}) as { profile?: { name?: unknown }; applyProfile?: Record<string, unknown> };
  const plain = (value: unknown) => (typeof value === "string" && value.trim() && !/^env:/i.test(value.trim()) ? value.trim() : undefined);
  const apply = doc.applyProfile ?? {};
  return {
    name: plain(doc.profile?.name) ?? "",
    headline: plain(apply.headline),
    email: plain(apply.email),
    phone: plain(apply.phone),
    linkedInUrl: plain(apply.linkedInUrl),
    ...(apply.headlineMode === "static" ? { headlineMode: "static" as const } : {}),
  };
}

export interface TailorResumeOptions extends DbOption {
  header: ResumeHeader;
  template?: ResumeTemplate;
  now?: string;
  /** The stored resume the rules pick for this listing (loadBaseResume()), whose bullets go first. */
  baseResume?: BaseResume | null;
  /** The career graph to build from instead of GigRadar's own, once Sosia owns the records (sosia/resume.ts). */
  facts?: ResumeFacts;
}

/**
 * A career graph that is not GigRadar's own: Sosia's answer for one listing,
 * loaded in memory (sosia/resume.ts). Its facts are read from `db` and cited
 * as `cite(nodeId)` (`sosia:fact/<id>`), never as `graph:<id>`.
 */
export interface ResumeFacts {
  db: NonNullable<DbOption["db"]>;
  cite: (nodeId: number) => string;
}

export interface TailoredResumeResult {
  record: TailoredResumeRecord;
  pdf: Buffer;
}

const MAX_EMPLOYERS = 6;
const MAX_PROJECTS = 6;
const MAX_BULLETS = 3;
const MAX_EXPERIENCE_BULLETS = 4;
// The richness gate (PANT-2816): of the most recent employers, at least this many need this many accomplishment bullets.
const RECENT_EMPLOYERS = 3;
const RICH_EMPLOYERS = 2;
const RICH_BULLETS = 2;
// A project is relevant when its evidence names this many of the listing's requirements and it scores near the best project.
const PROJECT_TERMS = 2;
const PROJECT_SCORE_SHARE = 0.4;
const MAX_SKILLS = 16;
const MAX_SENTENCE = 280;
const MIN_SENTENCE = 20;

// What may stand between quoted facts on one line: separators, never words.
const GLUE = /^[\s·|,:;()–—\-/.]*$/;

const padded = (text: string) => ` ${keyTokens(foldText(text)).join(" ")} `;

/** "2019-03 – 2021-06", "From 2019-03", "Until 2021-06", or null. A missing end is unknown, never "present". */
function datesLine(node: CareerNode): string | null {
  const start = typeof node.attributes.start === "string" ? node.attributes.start.trim() : "";
  const end = typeof node.attributes.end === "string" ? node.attributes.end.trim() : "";
  if (start && end) return `${start} – ${end}`;
  if (start) return `From ${start}`;
  if (end) return `Until ${end}`;
  return null;
}

function versionsLine(node: CareerNode, opts: DbOption): string | null {
  if (node.kind !== "skill") return null;
  const versions = [...new Set(listSkillVersions(node.id, opts).map(({ version }) => version.trim()).filter(Boolean))];
  return versions.length ? versions.join(", ") : null;
}

function deploymentUrl(node: CareerNode): string | null {
  if (node.kind !== "deployment") return null;
  const url = typeof node.attributes.url === "string" ? node.attributes.url : node.name;
  return /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Evidence that backs the node as direct experience, owner answers last.
 * A raw CSV export row is read as its prose cells (resume-hygiene.ts).
 */
function directEvidence(node: CareerNode, opts: DbOption) {
  return listCareerEvidence({ nodeId: node.id }, opts)
    .filter(backsDirectly)
    .sort((a, b) => Number(a.source.startsWith("answer:")) - Number(b.source.startsWith("answer:")) || a.id - b.id)
    .flatMap((evidence) => csvProseCells(evidence.passage).map((passage) => ({ ...evidence, passage })));
}

/**
 * The grounding source text of `graph:<nodeId>`: the facts the graph holds
 * on the node, one per line. Rebuilt the same way when a stored resume is
 * re-checked (verifyTailoredResume()).
 */
export function nodeSourceText(node: CareerNode, opts: DbOption = {}): string {
  const url = deploymentUrl(node);
  return [
    node.name,
    datesLine(node),
    versionsLine(node, opts),
    url ? `Live: ${url}` : null,
    ...directEvidence(node, opts).map(({ passage }) => passage),
  ].filter((line): line is string => !!line).join("\n");
}

function edgeSourceText(edge: CareerEdge, opts: DbOption): string | null {
  const from = getCareerNode(edge.fromId, opts);
  const to = getCareerNode(edge.toId, opts);
  return from && to && edge.rationale ? crossKnowledgeSourceText(from.name, to.name, edge.rationale) : null;
}

/** The text a source id names in the current graph, or undefined (profile sources are not graph facts). */
function graphSourceText(id: string, opts: DbOption): string | undefined {
  const node = /^graph:(\d+)$/.exec(id);
  if (node) {
    const found = getCareerNode(Number(node[1]), opts);
    return found ? nodeSourceText(found, opts) : undefined;
  }
  const cross = /^graph-cross:(\d+)$/.exec(id);
  if (cross) {
    const edge = listCareerEdges({ relation: "cross_knowledge" }, opts).find(({ id: edgeId }) => edgeId === Number(cross[1]));
    return edge ? edgeSourceText(edge, opts) ?? undefined : undefined;
  }
  return undefined;
}

/** A sentence a resume may carry: short enough for a bullet, no lack of anything, no placeholder, no casual aside, nothing resumeHygieneIssues() rejects. */
function usableSentence(sentence: string): boolean {
  return sentence.length >= MIN_SENTENCE && sentence.length <= MAX_SENTENCE &&
    !isSelfDisqualifyingNegativeClaim(sentence) && !hasUnresolvedPlaceholder(sentence) && !/[:;,]$/.test(sentence) &&
    !isCasualAside(sentence) && isResumeSafe(sentence);
}

interface Builder {
  sources: Map<string, string>;
  cite: (node: CareerNode) => string;
}

function builder(opts: DbOption, citeAs: (nodeId: number) => string = (nodeId) => `graph:${nodeId}`): Builder {
  const sources = new Map<string, string>();
  return {
    sources,
    cite: (node) => {
      const id = citeAs(node.id);
      if (!sources.has(id)) sources.set(id, nodeSourceText(node, opts));
      return id;
    },
  };
}

/** One line of facts from one source joined by " · ": the node's name and, when known, its dates. */
function nameLine(b: Builder, node: CareerNode): ResumeLine {
  const id = b.cite(node);
  const dates = datesLine(node);
  return {
    text: dates ? `${node.name} · ${dates}` : node.name,
    citations: [{ id, quote: node.name }, ...(dates ? [{ id, quote: dates }] : [])],
  };
}

/**
 * The evidence sentences of `nodes` that best speak to the listing: those
 * naming the most requirements first, in evidence order. With fewer than
 * `fallback` naming a requirement, the rest of the evidence, in order, fills
 * the list up to `fallback`. The owner's answers are never bullets: they
 * are stored as question and answer, and back the graph rather than speak
 * for it. A README blockquote
 * marker (`> `) is dropped from the front of a sentence; the rest is quoted.
 */
function bestSentences(b: Builder, nodes: CareerNode[], terms: string[], limit: number, fallback: number, opts: DbOption): ResumeLine[] {
  const seen = new Set<string>();
  const ranked = nodes
    .flatMap((node) => directEvidence(node, opts)
      .filter(({ source }) => !source.startsWith("answer:"))
      .flatMap(({ passage }) => splitSentences(passage).map((sentence) => ({ node, sentence: stripBlockquote(sentence) }))))
    .filter(({ sentence }) => usableSentence(sentence) && !seen.has(sentence) && !!seen.add(sentence))
    .map((item, order) => ({ ...item, order, hits: termHits(item.sentence, terms).length }));
  const relevant = ranked.filter(({ hits }) => hits > 0).sort((a, b) => b.hits - a.hits || a.order - b.order).slice(0, limit);
  const chosen = [...relevant, ...ranked.filter(({ hits }) => hits === 0).slice(0, Math.max(0, fallback - relevant.length))];
  return chosen.map(({ node, sentence }) => ({ text: sentence, citations: [{ id: b.cite(node), quote: sentence }] }));
}

const termHits = (text: string, terms: string[]) => terms.filter((term) => padded(text).includes(term));

/** The same claim, whatever its case, spacing or closing stop. */
const sameClaim = (a: string, b: string) => {
  const x = padded(a);
  const y = padded(b);
  return x.includes(y) || y.includes(x);
};

const latest = (node: CareerNode) => {
  const end = typeof node.attributes.end === "string" ? node.attributes.end : "";
  const start = typeof node.attributes.start === "string" ? node.attributes.start : "";
  return end || start;
};

// Words that say nothing about the role family a title belongs to.
const TITLE_NOISE = new Set("a an and the of for in at to with on remote hybrid onsite contract contractor fractional freelance interim part full time sr senior jr junior mid level i ii iii iv us usa".split(" "));
// Abbreviations a listing and a career title may each spell either way.
const TITLE_ALIASES: Array<[RegExp, string]> = [
  [/\bfdes?\b/g, "forward deployed engineer"],
  [/\bcto\b/g, "chief technology officer"],
  [/\bvp\b/g, "vice president"],
  [/\bml\b/g, "machine learning"],
  [/\bai\b/g, "artificial intelligence"],
];
function titleWords(title: string): Set<string> {
  let text = keyTokens(foldText(title)).join(" ");
  for (const [pattern, expansion] of TITLE_ALIASES) text = text.replace(pattern, expansion);
  return new Set(text.split(" ").filter((word) => word && !TITLE_NOISE.has(word)));
}
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((word) => b.has(word)).length;

/**
 * The headline for a listing (PANT-2813, PANT-2816): the career title from
 * the graph that shares the most words with the listing title (the latest on
 * a tie), quoted as held, unless the configured headline shares as many;
 * otherwise the configured headline as written. With `headlineMode: "static"`
 * the configured headline always stands. A headline is never made up.
 */
function alignedHeadline(b: Builder, listingTitle: string, configured: string | undefined, roles: CareerNode[], mode?: ResumeHeader["headlineMode"]): ResumeLine[] {
  const wanted = titleWords(listingTitle);
  const text = configured?.trim();
  if (text && mode === "static") return headlineLine(b, text);
  const own = text ? shared(titleWords(text), wanted) : 0;
  const best = roles
    .filter((role) => isResumeSafe(role.name))
    .map((role) => ({ role, score: shared(titleWords(role.name), wanted) }))
    .filter(({ score }) => score > own)
    .sort((x, y) => y.score - x.score || latest(y.role).localeCompare(latest(x.role)) || x.role.id - y.role.id)[0];
  if (best) return [{ text: best.role.name, citations: [{ id: b.cite(best.role), quote: best.role.name }] }];
  return text ? headlineLine(b, text) : [];
}

function headlineLine(b: Builder, text: string): ResumeLine[] {
  b.sources.set("profile:headline", text);
  return [{ text, citations: [{ id: "profile:headline", quote: text }] }];
}

/** Builds the resume document for a listing, and the requirements it was matched against. */
export function composeTailoredResume(
  listing: { title: string; description?: string | null },
  header: ResumeHeader,
  opts: DbOption & { baseResume?: BaseResume | null; facts?: ResumeFacts } = {},
): { resume: ResumeDocument; sources: Map<string, string>; requirements: RequirementEvidence[]; richness: ResumeRichness } {
  // The graph the facts come from: GigRadar's own, or Sosia's answer for this listing.
  const g: DbOption = opts.facts ? { db: opts.facts.db } : opts;
  const requirements = careerGraphRequirements([listing.title, listing.description ?? ""], { ...g, limit: 40 });
  const b = builder(g, opts.facts?.cite);
  const nodes = listCareerNodes({}, g);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const edges = listCareerEdges({}, g);
  const plain = edges.filter(({ relation }) => relation !== "cross_knowledge");

  const direct = requirements.filter(({ status }) => status === "direct");
  const wanted = new Set(direct.flatMap((r) => r.direct.map(({ nodeId }) => nodeId)));
  const terms = [...new Set(direct.flatMap((r) => [r.requirement, ...r.direct.map(({ name }) => name)]).map(padded))].filter((t) => t.trim());
  const crossEdges = new Set(requirements.flatMap((r) => r.crossKnowledge.filter(({ ownerConfirmed }) => ownerConfirmed).map(({ edgeId }) => edgeId)));

  // Relevance of a piece of work: its links to the matched requirement nodes, the
  // transferable experience it backs, and how many of its evidence sentences name them.
  const relevance = (node: CareerNode) => {
    const links = plain.filter((e) => (e.fromId === node.id && wanted.has(e.toId)) || (e.toId === node.id && wanted.has(e.fromId))).length;
    const transfers = edges.filter((e) => e.relation === "cross_knowledge" && e.fromId === node.id && crossEdges.has(e.id)).length;
    const text = padded(nodeSourceText(node, g));
    const named = terms.filter((term) => text.includes(term)).length;
    return links * 3 + transfers * 2 + named;
  };
  const rank = (kind: CareerNode["kind"]) =>
    nodes
      .filter((node) => node.kind === kind && isResumeSafe(node.name))
      .map((node) => ({ node, score: relevance(node) }))
      .sort((a, b) => b.score - a.score || latest(b.node).localeCompare(latest(a.node)) || a.node.id - b.node.id);

  const sections: ResumeSection[] = [];

  // Experience: employers, the roles held at each, and their accomplishments: the
  // base resume's bullets for the employer first (those naming a requirement
  // ahead), then the evidence on the employer and its roles. An employer with
  // no accomplishment to show is left out rather than printed as a bare heading.
  const employers = nodes.filter((node) => node.kind === "employer" && isResumeSafe(node.name));
  const base = opts.baseResume?.text.trim() ? opts.baseResume : null;
  const baseId = base ? `resume:${base.id}` : "";
  const baseUsed: string[] = [];
  const baseLines = (employer: CareerNode): ResumeLine[] => {
    if (!base) return [];
    const others = employers.filter(({ id }) => id !== employer.id).map(({ name }) => name);
    return employerBullets(base.text, employer.name, others)
      .map(stripBlockquote)
      .filter(usableSentence)
      .map((text, order) => ({ text, order, hits: termHits(text, terms).length }))
      .sort((x, y) => y.hits - x.hits || x.order - y.order)
      .map(({ text }) => ({ text, citations: [{ id: baseId, quote: text }] }));
  };
  // The work node behind each Experience and Projects entry.
  const workOf = new Map<ResumeEntry, number>();
  const experience: ResumeEntry[] = rank("employer").slice(0, MAX_EMPLOYERS).flatMap(({ node }) => {
    const roles = plain
      .filter((e) => e.relation === "role_at" && e.toId === node.id)
      .map((e) => byId.get(e.fromId))
      .filter((role): role is CareerNode => !!role && isResumeSafe(role.name))
      .sort((x, y) => latest(y).localeCompare(latest(x)) || x.id - y.id);
    const bullets: ResumeLine[] = [];
    for (const line of [...baseLines(node), ...bestSentences(b, [node, ...roles], terms, MAX_EXPERIENCE_BULLETS, RICH_BULLETS, g)]) {
      if (bullets.length < MAX_EXPERIENCE_BULLETS && !bullets.some(({ text }) => sameClaim(text, line.text))) bullets.push(line);
    }
    // Accomplishments ahead of a bare list of tools; an employer with none is dropped.
    const ordered = [...bullets.filter(({ text }) => isSubstantiveBullet(text)), ...bullets.filter(({ text }) => !isSubstantiveBullet(text))];
    if (!ordered.some(({ text }) => isSubstantiveBullet(text))) return [];
    for (const { citations } of ordered) if (citations[0]?.id === baseId) baseUsed.push(citations[0].quote);
    const entry: ResumeEntry = { title: nameLine(b, node), lines: roles.map((role) => nameLine(b, role)), bullets: ordered };
    workOf.set(entry, node.id);
    return [entry];
  });
  if (baseUsed.length) b.sources.set(baseId, baseUsed.join("\n"));
  if (experience.length) sections.push({ title: "Experience", entries: experience });

  // Projects that touch the listing: their strongest evidence, what they achieved, and where they run.
  // Only a project whose evidence names several of the listing's requirements,
  // and that scores near the best one, is kept: never one that only shares a tool.
  const rankedProjects = rank("project").filter(({ score }) => score > 0);
  const topProject = rankedProjects[0]?.score ?? 0;
  const projects: ResumeEntry[] = rankedProjects.flatMap(({ node, score }) => {
    if (score < topProject * PROJECT_SCORE_SHARE) return [];
    const said = bestSentences(b, [node], terms, MAX_BULLETS, 0, g);
    if (new Set(said.flatMap(({ text }) => termHits(text, terms))).size < PROJECT_TERMS) return [];
    const out = plain.filter((e) => e.fromId === node.id);
    const linked = (relation: CareerEdge["relation"]) =>
      out.filter((e) => e.relation === relation).map((e) => byId.get(e.toId)).filter((n): n is CareerNode => !!n).sort((x, y) => x.id - y.id);
    const outcomes = linked("achieved")
      .filter((outcome) => outcome.name.trim().length >= 3 && !isSelfDisqualifyingNegativeClaim(outcome.name) && !hasUnresolvedPlaceholder(outcome.name) && isResumeSafe(outcome.name))
      .map((outcome): ResumeLine => ({ text: outcome.name, citations: [{ id: b.cite(outcome), quote: outcome.name }] }));
    const live = linked("deployed_as").flatMap((deployment): ResumeLine[] => {
      const url = deploymentUrl(deployment);
      return url ? [{ text: `Live: ${url}`, citations: [{ id: b.cite(deployment), quote: `Live: ${url}` }] }] : [];
    });
    const entry: ResumeEntry = { title: nameLine(b, node), lines: [], bullets: [...said, ...outcomes, ...live] };
    workOf.set(entry, node.id);
    return [entry];
  }).slice(0, MAX_PROJECTS);
  if (projects.length) sections.push({ title: "Projects", entries: projects });

  // Skills: the listing's matched skills first, then the rest the chosen work used, with versions.
  const chosenWork = new Set([...experience, ...projects].map((entry) => workOf.get(entry)!));
  const used = plain
    .filter((e) => e.relation === "uses_skill" && chosenWork.has(e.fromId))
    .map((e) => e.toId);
  const skillIds = [...new Set([...direct.flatMap((r) => r.direct.filter(({ kind }) => kind === "skill").map(({ nodeId }) => nodeId)), ...used])];
  const skills = skillIds
    .map((id) => byId.get(id))
    .filter((node): node is CareerNode => !!node && node.kind === "skill" && isResumeSafe(node.name))
    .slice(0, MAX_SKILLS)
    .map((node): ResumeLine => {
      const id = b.cite(node);
      const versions = versionsLine(node, g);
      return {
        text: versions ? `${node.name} ${versions}` : node.name,
        citations: [{ id, quote: node.name }, ...(versions ? [{ id, quote: versions }] : [])],
      };
    });
  const domains = direct
    .flatMap((r) => r.direct.filter(({ kind }) => kind === "domain").map(({ nodeId }) => byId.get(nodeId)))
    .filter((node): node is CareerNode => !!node && isResumeSafe(node.name))
    .filter((node, index, all) => all.findIndex(({ id }) => id === node.id) === index)
    .map((node): ResumeLine => ({ text: node.name, citations: [{ id: b.cite(node), quote: node.name }] }));
  const skillEntries: ResumeEntry[] = [];
  if (skills.length) skillEntries.push({ title: { text: "Technical", citations: [] }, lines: [], bullets: skills });
  if (domains.length) skillEntries.push({ title: { text: "Domains", citations: [] }, lines: [], bullets: domains });
  if (skillEntries.length) sections.push({ title: "Skills", entries: skillEntries });

  // Transferable experience: only owner-confirmed cross-knowledge, framed as transferable, in the owner's words.
  const transfers = requirements
    .filter(({ status }) => status === "cross_knowledge")
    .flatMap((r) => r.crossKnowledge.filter(({ ownerConfirmed, rationale }) => ownerConfirmed && rationale.trim()).slice(0, 1))
    .map(({ edgeId, from, to, rationale }): ResumeLine => {
      const id = `graph-cross:${edgeId}`;
      b.sources.set(id, crossKnowledgeSourceText(from, to, rationale));
      const claim = `${from} transfers to ${to}.`;
      return { text: `${claim} ${rationale.trim()}`, citations: [{ id, quote: claim }, { id, quote: rationale.trim() }] };
    })
    .filter(({ text }) => isResumeSafe(text) && splitSentences(text).every((s) => !isSelfDisqualifyingNegativeClaim(s) && !hasUnresolvedPlaceholder(s)));
  if (transfers.length) sections.push({ title: "Transferable experience", entries: [{ lines: [], bullets: transfers }] });

  const profileLine = (key: string, value: string | undefined): ResumeLine[] => {
    const text = value?.trim();
    if (!text) return [];
    b.sources.set(`profile:${key}`, text);
    return [{ text, citations: [{ id: `profile:${key}`, quote: text }] }];
  };
  const name = profileLine("name", header.name)[0] ?? { text: "", citations: [] };
  const contact = [
    ...profileLine("email", header.email),
    ...profileLine("phone", header.phone),
    ...profileLine("linkedInUrl", header.linkedInUrl),
    ...(header.links ?? []).flatMap((link, index) => profileLine(`links.${index}`, link)),
  ];
  // The richness gate: the most recent employers the graph knows, and how many of them carry enough accomplishments.
  const recent = [...employers].sort((x, y) => latest(y).localeCompare(latest(x)) || x.id - y.id).slice(0, RECENT_EMPLOYERS);
  const rich = experience.filter((entry) => entry.bullets.filter(({ text }) => isSubstantiveBullet(text)).length >= RICH_BULLETS)
    .map((entry) => workOf.get(entry)!);
  const richRecent = recent.filter((node) => rich.includes(node.id)).map(({ name }) => name);
  const needed = Math.min(RICH_EMPLOYERS, employers.length || RICH_EMPLOYERS);
  const richness: ResumeRichness = {
    recentEmployers: recent.map(({ name }) => name),
    richEmployers: richRecent,
    sparse: richRecent.length < needed
      ? `${richRecent.length} of the ${recent.length} most recent employers carry ${RICH_BULLETS} or more accomplishment bullets; ${needed} are needed`
      : null,
  };
  return {
    resume: { name, header: [...alignedHeadline(b, listing.title, header.headline, nodes.filter(({ kind }) => kind === "role"), header.headlineMode), ...contact], sections },
    sources: b.sources,
    requirements,
    richness,
  };
}

/** How much work the resume shows (PANT-2816). `sparse` says why it is too little to send, or is null. */
export interface ResumeRichness {
  recentEmployers: string[];
  richEmployers: string[];
  sparse: string | null;
}

/** Every line of the resume in reading order. Section and group headings are layout, not claims. */
function claimLines(resume: ResumeDocument): ResumeLine[] {
  return [
    resume.name,
    ...resume.header,
    ...resume.sections.flatMap(({ entries }) =>
      entries.flatMap((entry) => [...(entry.title?.citations.length ? [entry.title] : []), ...entry.lines, ...entry.bullets])),
  ];
}

/**
 * Runs every resume line through reviewGrounding(). Each sentence is cited
 * to the sources whose text holds it whole; a sentence built from several
 * facts ("Staff Engineer · 2019 – 2021") is cited to those facts, and only
 * when nothing but separators lies between them. Anything else is
 * `unsupported`, so it comes back as a warning and blocks the resume.
 * `backed` is false when the graph backs none of the listing's requirements,
 * directly or by an owner-confirmed transfer: such a resume is not tailored.
 */
export function reviewTailoredResume(resume: ResumeDocument, sources: Map<string, string>, backed = true) {
  const lines = claimLines(resume);
  const answers: Record<string, string> = {};
  const assessments: Array<{ index: number; status: "supported" | "unsupported"; sources: Array<{ id: string; quote: string }> }> = [];
  const problems: string[] = [];
  let index = 0;
  lines.forEach((line, n) => {
    answers[`line:${n}`] = line.text;
    if (hasUnresolvedPlaceholder(line.text)) problems.push(`placeholder: ${line.text}`);
    for (const { code, message } of resumeHygieneIssues(line.text)) problems.push(`hygiene:${code}: "${line.text}" ${message}`);
    for (const sentence of splitSentences(line.text)) {
      const whole = line.citations.filter(({ id }) => sources.get(id)?.includes(sentence));
      if (whole.length) {
        assessments.push({ index, status: "supported", sources: whole.map(({ id }) => ({ id, quote: sentence })) });
      } else {
        const parts = line.citations.filter(({ quote }) => quote.trim() && sentence.includes(quote));
        const rest = [...parts].sort((a, b) => b.quote.length - a.quote.length).reduce((text, { quote }) => text.split(quote).join(" "), sentence);
        assessments.push(parts.length && GLUE.test(rest)
          ? { index, status: "supported", sources: parts }
          : { index, status: "unsupported", sources: line.citations });
      }
      index++;
    }
  });
  if (!resume.name.text.trim()) problems.push("no name: set profile.name in config");
  if (!backed || !resume.sections.length) problems.push("the career graph backs nothing this listing asks for");
  const grounding = reviewGrounding({ coverText: "", answers }, [], sources, { assessments });
  const citations: TailoredResumeCitation[] = lines.map((line, n) => ({
    line: `line:${n}`,
    text: line.text,
    ids: [...new Set(line.citations.map(({ id }) => id))],
    quotes: line.citations,
  }));
  return { grounding: { ...grounding, problems }, citations, blocked: grounding.warnings.length > 0 || problems.length > 0 };
}

/**
 * Why `listing` gives a tailored resume nothing to tailor to, or null
 * (PANT-3062): it has no description, or its description names nothing the
 * career graph backs directly or by an owner-confirmed transfer. Tailoring
 * such a listing only yields a skeleton (titles without bullets, skills off
 * the target), so the caller sends the stored resume the rules choose for
 * the role instead. The title alone is not enough: it says what the role is
 * called, not what it asks for.
 */
export function tailoringFallbackReason(listing: { description?: string | null }, opts: DbOption & { facts?: ResumeFacts } = {}): string | null {
  const description = listing.description?.trim() ?? "";
  if (!description) return "the listing has no description to tailor to";
  const requirements = careerGraphRequirements([description], opts.facts ? { db: opts.facts.db } : opts);
  if (!requirements.some((r) => r.direct.length > 0 || r.crossKnowledge.some((c) => c.ownerConfirmed))) {
    return "the listing's description names no requirement the career graph backs";
  }
  return null;
}

/**
 * Generates, gates and stores a resume tailored to the stored gig `gigKey`.
 * A resume that fails the grounding review is still stored (as `blocked`,
 * with the warnings) so the owner can see why, but it can never be attached
 * to an application or written out for upload. One that passes it but fails
 * the richness gate is stored as `sparse`, with the reason, and is not sent
 * either.
 */
export function tailorResume(gigKey: string, opts: TailorResumeOptions): TailoredResumeResult {
  const db = opts.db ?? getDb();
  const key = resolveGigKey(gigKey, { db });
  const gig = getGig(key, { db });
  if (!gig) throw new Error(`No gig "${gigKey}"`);
  const template = opts.template ?? "classic";
  if (!RESUME_TEMPLATES.includes(template)) throw new Error(`Unknown resume template "${template}"`);
  const { resume, sources, requirements, richness } = composeTailoredResume(gig, opts.header, { db, baseResume: opts.baseResume, facts: opts.facts });
  const backed = requirements.some((r) => r.direct.length > 0 || r.crossKnowledge.some((c) => c.ownerConfirmed));
  const review = reviewTailoredResume(resume, sources, backed);
  const pdf = renderResumePdf(resume, template);
  const record = saveTailoredResume(
    {
      gigKey: key,
      template,
      status: review.blocked ? "blocked" : richness.sparse ? "sparse" : "ready",
      markdown: renderResumeMarkdown(resume),
      pdf,
      citations: review.citations,
      grounding: { ...review.grounding, ...(richness.sparse ? { sparse: richness.sparse } : {}) },
      requirements: careerGraphSummary(requirements),
    },
    { db, now: opts.now },
  );
  return { record, pdf };
}

/**
 * Re-checks a stored resume against the graph as it is now: every quote
 * cited to a graph node or cross-knowledge edge must still occur in that
 * fact. `stale` lists the lines whose facts changed or were removed;
 * profile and base resume lines are not graph facts and are listed under
 * `unchecked`, as are lines cited to Sosia (`sosia:`): those facts are
 * Sosia's, and GigRadar no longer holds them to check.
 */
export function verifyTailoredResume(id: number, opts: DbOption = {}) {
  const record = getTailoredResume(id, opts);
  if (!record) throw new Error(`No tailored resume ${id}`);
  const texts = new Map<string, string | undefined>();
  const stale: Array<{ line: string; text: string; id: string }> = [];
  const unchecked = new Set<string>();
  for (const citation of record.citations) {
    for (const { id: source, quote } of citation.quotes) {
      if (source.startsWith("profile:") || source.startsWith("resume:") || source.startsWith("sosia:")) {
        unchecked.add(source);
        continue;
      }
      if (!texts.has(source)) texts.set(source, graphSourceText(source, opts));
      if (!texts.get(source)?.includes(quote)) stale.push({ line: citation.line, text: citation.text, id: source });
    }
  }
  return { id, status: record.status, current: record.status === "ready" && stale.length === 0, stale, unchecked: [...unchecked].sort() };
}

/**
 * Writes a ready resume's PDF under the data directory for upload and
 * returns it the way the apply engine takes a resume (`{ id, fileRef }`),
 * with id `tailored:<id>` so the application records exactly which one was
 * sent. Refuses a blocked or sparse resume.
 */
export function tailoredResumeFile(id: number, opts: DbOption & { dir?: string } = {}): { id: string; fileRef: string } {
  const record = getTailoredResume(id, opts);
  if (!record) throw new Error(`No tailored resume ${id}`);
  if (record.status !== "ready") throw new Error(`Tailored resume ${id} did not pass the grounding gate${record.status === "sparse" ? " (too sparse to send)" : ""} and cannot be sent`);
  const dir = opts.dir ?? path.join(getDefaultDataDir(), "tailored-resumes");
  const file = path.join(dir, `resume-${id}-${record.pdfSha256.slice(0, 12)}.pdf`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, getTailoredResumePdf(id, opts)!);
  }
  return { id: `tailored:${id}`, fileRef: file };
}
