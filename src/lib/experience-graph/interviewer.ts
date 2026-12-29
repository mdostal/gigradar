// The adaptive interviewer core (PANT-2179): what to ask next, decided from
// a snapshot of the Experience Graph alone. It is pure: no database, no
// model, no clock but the `now` it is given, so it stays inside the module
// boundary and can be lifted out with it. The host (gigradar's
// src/lib/career-graph/live-interview.ts) reads the snapshot, asks the
// question this module picks and writes the owner's answer.
//
// - Career depth. `detectCareerDepth()` reads dated employment (internships
//   and student jobs left out), senior titles and education to place the
//   owner as `early_career`, `mid_career` or `staff_exec`. The owner can
//   always override it.
// - Chapters. `planChapters()` lays the interview out by depth: an intern
//   gets a five-minute pass (coursework, capstone and lab projects,
//   internships and hackathons, concepts and tools, one question each and
//   at most one follow-up); a 20-year veteran gets a chapter per company or
//   era, then flagship systems, trade-offs, leadership scope, incident war
//   stories and the work they no longer want.
// - Gap probing, after Dialogue-KT (knowledge tracing over a dialogue):
//   each node gets an estimate of how much of it the graph already holds
//   from the owner (`knowledgeState()`, 0..1, raised by confirmed evidence
//   and answered facets). `rankGapProbes()` scores every open gap in a
//   chapter (an ambiguous claim, a missing number, a skill that never
//   transferred anywhere, a stale skill to re-date, an unconfirmed
//   inference, an unanswered facet) by the gap's value times what is still
//   unknown, and the interview asks the best one. Answers raise the state,
//   so the next pick moves on by itself.
// - Voice. `parseVoiceTranscript()` cleans a push-to-talk or voice-memo
//   transcript (timestamps, speaker labels, cue numbers, fillers, stutters)
//   and reads a trailing "keep going", "skip chapter" or "wrap up" as a
//   control rather than as part of the answer.
import { computeFreshness } from "./freshness.js";
import type { CareerFacet, CareerNodeKind, ConfirmationState, FluencyTier } from "./schema.js";
import type { CareerEdgeRelation, CareerEvidenceKind, CareerEvidenceStance } from "./schema.js";

// ---------------------------------------------------------------- snapshot

export interface SnapshotNode {
  id: number;
  kind: CareerNodeKind;
  name: string;
  summary: string | null;
  attributes: Record<string, unknown>;
  validFrom: string | null;
  validTo: string | null;
  confirmationState: ConfirmationState;
  fluencyTier: FluencyTier | null;
  lastPracticedAt: string | null;
}

export interface SnapshotEdge {
  id: number;
  fromId: number;
  toId: number;
  relation: CareerEdgeRelation;
  confirmationState: ConfirmationState;
}

export interface SnapshotEvidence {
  /** `node:<id>`, `edge:<id>` or `version:<id>`. */
  target: string;
  sourceKind: CareerEvidenceKind;
  passage: string;
  ownerConfirmed: boolean;
  stance: CareerEvidenceStance | null;
  /** A fact an interview extracted and staged for the owner's confirmation: not the owner disputing a source. */
  proposal?: boolean;
}

export interface SnapshotFacet {
  nodeId: number;
  facet: CareerFacet;
  status: "answered" | "skipped";
  value: string | null;
}

/** The current (not invalidated) graph, as the planner sees it. */
export interface GraphSnapshot {
  nodes: SnapshotNode[];
  edges: SnapshotEdge[];
  evidence: SnapshotEvidence[];
  facets: SnapshotFacet[];
}

// ---------------------------------------------------------------- career depth

export const CAREER_DEPTH_PROFILES = ["early_career", "mid_career", "staff_exec"] as const;
export type CareerDepthProfile = (typeof CAREER_DEPTH_PROFILES)[number];

/** How hard each depth digs: the time it aims for, questions per chapter, and follow-ups per facet. */
export interface DepthPacing {
  targetMinutes: number;
  questionsPerChapter: number;
  maxFollowUps: number;
}

export const DEPTH_PACING: Record<CareerDepthProfile, DepthPacing> = {
  early_career: { targetMinutes: 5, questionsPerChapter: 2, maxFollowUps: 1 },
  mid_career: { targetMinutes: 20, questionsPerChapter: 4, maxFollowUps: 2 },
  staff_exec: { targetMinutes: 45, questionsPerChapter: 6, maxFollowUps: 3 },
};

const EARLY_ROLE = /\b(intern(ship)?|co-?op|apprentice|student|trainee|teaching assistant|research assistant|graduate assistant|summer analyst)\b/i;
const SENIOR_TITLE = /\b(staff|principal|distinguished|director|vp|vice president|head of|chief|cto|cio|ciso|ceo|coo|founder|co-?founder|partner|fellow|architect)\b/i;
const DAY_MS = 86_400_000;

/** Start of a partial ISO date ("2019" is 1 January 2019); NaN when unreadable. */
function startOf(text: string): number {
  const value = text.trim();
  const match = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(value);
  if (match) return Date.UTC(Number(match[1]), match[2] ? Number(match[2]) - 1 : 0, match[3] ? Number(match[3]) : 1);
  return Date.parse(value);
}

function dateField(node: SnapshotNode, field: "start" | "end"): string | null {
  const own = field === "start" ? node.validFrom : node.validTo;
  if (own) return own;
  const value = node.attributes[field];
  return typeof value === "string" && /^\d{4}/.test(value.trim()) ? value.trim() : null;
}

const titleOf = (node: SnapshotNode) => [node.name, typeof node.attributes.title === "string" ? node.attributes.title : ""].join(" ");

export interface CareerDepth {
  profile: CareerDepthProfile;
  /** Years between the first and last dated professional role, internships left out; null when nothing is dated. */
  years: number | null;
  /** Why: one plain statement per signal used. */
  signals: string[];
}

/**
 * Places the owner by career depth. Professional years are the merged span
 * of dated employer, role and client nodes whose title is not an
 * internship or student job (an open end runs to `now`). Under 3 years, or
 * no professional role but some education or coursework, is
 * `early_career`; 12 years or more, or 8 or more with a staff/principal/
 * director-level title, is `staff_exec`; otherwise `mid_career`. With
 * nothing to go on it says `mid_career` and that it is a default.
 */
export function detectCareerDepth(snapshot: GraphSnapshot, now: Date | string = new Date()): CareerDepth {
  const nowMs = typeof now === "string" ? Date.parse(now) : now.getTime();
  const signals: string[] = [];
  const work = snapshot.nodes.filter((node) => node.kind === "employer" || node.kind === "role" || node.kind === "client");
  const professional = work.filter((node) => !EARLY_ROLE.test(titleOf(node)));
  const early = work.length - professional.length;
  const spans: Array<[number, number]> = [];
  for (const node of professional) {
    const start = dateField(node, "start");
    if (!start || Number.isNaN(startOf(start))) continue;
    const end = dateField(node, "end");
    const endMs = end && !Number.isNaN(startOf(end)) ? Math.max(startOf(end), startOf(start)) : nowMs;
    spans.push([startOf(start), endMs]);
  }
  // Overlapping roles count once: merge the spans before adding them up.
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: [number, number] | null = null;
  for (const span of spans) {
    if (current && span[0] <= current[1]) current[1] = Math.max(current[1], span[1]);
    else {
      if (current) total += current[1] - current[0];
      current = [...span];
    }
  }
  if (current) total += current[1] - current[0];
  const years = spans.length ? Math.round((total / (365.25 * DAY_MS)) * 10) / 10 : null;
  const senior = professional.filter((node) => SENIOR_TITLE.test(titleOf(node))).map((node) => node.name);
  const schooling = snapshot.nodes.filter((node) => node.kind === "education" || node.kind === "coursework").length;

  if (years !== null) signals.push(`${years} years of dated professional roles`);
  if (early) signals.push(`${early} internship or student role(s), not counted as professional years`);
  if (senior.length) signals.push(`senior title(s): ${senior.slice(0, 3).join(", ")}`);
  if (schooling) signals.push(`${schooling} education or coursework node(s)`);

  let profile: CareerDepthProfile;
  if (years === null) {
    if (professional.length === 0 && (schooling > 0 || early > 0)) profile = "early_career";
    else if (senior.length) profile = "staff_exec";
    else {
      profile = "mid_career";
      signals.push("no dated professional roles: mid_career is a default, ask the owner");
    }
  } else if (years < 3) profile = "early_career";
  else if (years >= 12 || (years >= 8 && senior.length > 0)) profile = "staff_exec";
  else profile = "mid_career";
  return { profile, years, signals };
}

// ---------------------------------------------------------------- chapters

/** What a chapter asks about; the probe of its opening question tells the host how to phrase it. */
export interface InterviewChapter {
  key: string;
  title: string;
  /** One line to show the owner when the chapter opens. */
  intro: string;
  nodeIds: number[];
  /** The facets this chapter asks, in order. Empty: only gap probes. */
  facets: CareerFacet[];
  /** Asked once when the chapter has no node yet, or before its node questions: an open question whose answer the agent attaches (`attachKind`). */
  openPrompt: string | null;
  /** The node kind an answer to the open prompt usually describes. */
  attachKind: CareerNodeKind | null;
  /** Questions this chapter may ask, opening question included. */
  budget: number;
  /** Probes that lead in this chapter: an incidents chapter opens on `failure`. */
  leadProbe: InterviewProbeKind | null;
}

/** What a question digs for. The first six are the PANT-2019 follow-ups; the rest are PANT-2179 gap probes. */
export type InterviewProbeKind =
  | "gap"
  | "confirm"
  | "metric"
  | "why"
  | "comparison"
  | "failure"
  | "scale"
  | "freshness"
  | "transfer"
  | "ambiguity"
  | "chapter";

interface ChapterTemplate {
  key: string;
  title: string;
  intro: string;
  kinds: CareerNodeKind[];
  facets: CareerFacet[];
  openPrompt: string | null;
  attachKind: CareerNodeKind | null;
  leadProbe?: InterviewProbeKind;
  /** Pick at most this many nodes (most evidence first). */
  maxNodes?: number;
  /** Budget multiplier over the depth's questionsPerChapter. */
  weight?: number;
}

const EARLY_CHAPTERS: ChapterTemplate[] = [
  {
    key: "coursework",
    title: "Coursework",
    intro: "The classes that taught you the most, quickly.",
    kinds: ["education", "coursework", "certification"],
    facets: ["summary", "stack"],
    openPrompt: "Which two or three courses taught you the most that you'd use on the job? Name the course and the one thing you built or learned in it.",
    attachKind: "coursework",
    maxNodes: 4,
  },
  {
    key: "capstone",
    title: "Capstone and lab projects",
    intro: "The projects you'd show an interviewer.",
    kinds: ["project"],
    facets: ["summary", "role", "stack", "outcomes"],
    openPrompt: "Tell me about your capstone, thesis or best lab project: what it did, what you built yourself, and with what.",
    attachKind: "project",
    maxNodes: 3,
    weight: 1.5,
  },
  {
    key: "internships",
    title: "Internships and hackathons",
    intro: "Where you worked on something real.",
    kinds: ["employer", "role", "client", "milestone"],
    facets: ["role", "outcomes"],
    openPrompt: "Any internships, hackathons, research jobs or open-source contributions? Pick the one you're proudest of and say what you shipped.",
    attachKind: "role",
    maxNodes: 3,
  },
  {
    key: "concepts",
    title: "Concepts and tools",
    intro: "What you know well enough to use without looking it up.",
    kinds: ["skill", "concept", "methodology"],
    facets: ["dates"],
    openPrompt: null,
    attachKind: "skill",
    maxNodes: 6,
  },
];

const MID_CHAPTERS: ChapterTemplate[] = [
  {
    key: "roles",
    title: "Roles",
    intro: "Each role: what you owned and what changed because of you.",
    kinds: ["employer", "role", "client"],
    facets: ["role", "outcomes", "dates"],
    openPrompt: null,
    attachKind: "employer",
    maxNodes: 4,
  },
  {
    key: "projects",
    title: "Key projects",
    intro: "The projects that best show your work.",
    kinds: ["project"],
    facets: ["summary", "stack", "outcomes", "scale", "decisions", "architecture"],
    openPrompt: "Which project from the last few years would you most want a hiring manager to ask you about?",
    attachKind: "project",
    maxNodes: 4,
    weight: 1.5,
  },
  {
    key: "skills",
    title: "Skills and transfers",
    intro: "What's current, what's rusty, and what carries over to other domains.",
    kinds: ["skill", "methodology", "domain"],
    facets: ["dates", "decisions"],
    openPrompt: null,
    attachKind: "skill",
    maxNodes: 6,
  },
  {
    key: "boundaries",
    title: "What you want next",
    intro: "The work you want more of, and the work you'd rather not do again.",
    kinds: [],
    facets: [],
    openPrompt: "What kind of work do you want more of next, and what would you rather not do again (stacks, domains, on-call, management)?",
    attachKind: null,
  },
];

const SENIOR_CHAPTERS: ChapterTemplate[] = [
  {
    key: "flagship",
    title: "Flagship systems",
    intro: "The systems you'd put your name on: architecture, scale and numbers.",
    kinds: ["project"],
    facets: ["architecture", "scale", "outcomes", "stack"],
    openPrompt: "Which system are you proudest of across your career? Start with what it did and how big it got.",
    attachKind: "project",
    leadProbe: "scale",
    maxNodes: 4,
    weight: 1.5,
  },
  {
    key: "tradeoffs",
    title: "Trade-offs",
    intro: "The calls you made, what you weighed them against and what they cost.",
    kinds: ["project", "skill"],
    facets: ["decisions"],
    openPrompt: null,
    attachKind: "project",
    leadProbe: "comparison",
    maxNodes: 4,
  },
  {
    key: "leadership",
    title: "Leadership and scope",
    intro: "Teams, budgets, org scope and who you grew.",
    kinds: ["role", "employer"],
    facets: ["role"],
    openPrompt: "What was the largest scope you've owned: people, teams, budget, systems? And who did you grow into a lead?",
    attachKind: "role",
    leadProbe: "scale",
    maxNodes: 3,
  },
  {
    key: "incidents",
    title: "Incident war stories",
    intro: "What broke, how you found it, and what you changed after.",
    kinds: ["project"],
    facets: ["architecture", "scale"],
    openPrompt: "Tell me about the worst outage or incident you owned: what broke, how you found it, and what you changed afterwards.",
    attachKind: "project",
    leadProbe: "failure",
    maxNodes: 3,
  },
  {
    key: "transfers",
    title: "Cross-domain bridges",
    intro: "Where your experience carries over to a domain you haven't worked in by name.",
    kinds: ["skill", "domain", "methodology", "concept"],
    facets: [],
    openPrompt: null,
    attachKind: "domain",
    leadProbe: "transfer",
    maxNodes: 6,
  },
  {
    key: "boundaries",
    title: "Boundaries and preferences",
    intro: "What you'll take on now, and what you won't.",
    kinds: [],
    facets: [],
    openPrompt: "What work do you want to be hired for now, and what won't you take on any more (hands-on coding, on-call, people management, certain domains)?",
    attachKind: null,
  },
];

const ERA_FACETS: CareerFacet[] = ["role", "outcomes", "scale", "dates"];

function evidenceCount(snapshot: GraphSnapshot): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of snapshot.evidence) counts.set(item.target, (counts.get(item.target) ?? 0) + 1);
  return counts;
}

/** Nodes of the given kinds, most evidence first, recent first on a tie. A skill counts only when some work uses it. */
function pickNodes(snapshot: GraphSnapshot, kinds: CareerNodeKind[], max: number, exclude: Set<number>): number[] {
  const counts = evidenceCount(snapshot);
  const used = new Set(snapshot.edges.filter((edge) => edge.relation === "uses_skill" || edge.relation === "practiced_in").flatMap((edge) => [edge.fromId, edge.toId]));
  return snapshot.nodes
    .filter((node) => kinds.includes(node.kind) && !exclude.has(node.id))
    .filter((node) => node.kind !== "skill" || used.has(node.id) || node.confirmationState === "owner_confirmed")
    .sort((a, b) => (counts.get(`node:${b.id}`) ?? 0) - (counts.get(`node:${a.id}`) ?? 0) || (dateField(b, "start") ?? "").localeCompare(dateField(a, "start") ?? "") || a.id - b.id)
    .slice(0, max)
    .map((node) => node.id);
}

/**
 * The chapters of an interview at this depth, with the nodes each will ask
 * about. A senior interview opens with one chapter per employer or client
 * (latest first, at most six), each holding the company, its roles and the
 * projects that were part of it.
 */
export function planChapters(snapshot: GraphSnapshot, profile: CareerDepthProfile): InterviewChapter[] {
  const pacing = DEPTH_PACING[profile];
  const chapters: InterviewChapter[] = [];
  const used = new Set<number>();
  const toChapter = (template: ChapterTemplate, nodeIds: number[]): InterviewChapter => ({
    key: template.key,
    title: template.title,
    intro: template.intro,
    nodeIds,
    facets: template.facets,
    openPrompt: template.openPrompt,
    attachKind: template.attachKind,
    budget: Math.max(1, Math.round(pacing.questionsPerChapter * (template.weight ?? 1))),
    leadProbe: template.leadProbe ?? null,
  });

  if (profile === "staff_exec") {
    const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
    const companies = snapshot.nodes
      .filter((node) => node.kind === "employer" || node.kind === "client")
      .sort((a, b) => (dateField(b, "start") ?? "").localeCompare(dateField(a, "start") ?? "") || a.id - b.id)
      .slice(0, 6);
    for (const company of companies) {
      const members = snapshot.edges
        .filter((edge) => edge.toId === company.id && (edge.relation === "role_at" || edge.relation === "part_of" || edge.relation === "client_of"))
        .map((edge) => byId.get(edge.fromId))
        .filter((node): node is SnapshotNode => Boolean(node) && (node!.kind === "role" || node!.kind === "project"))
        .map((node) => node.id);
      const span = [dateField(company, "start"), dateField(company, "end")].filter(Boolean).join(" to ");
      chapters.push({
        key: `era:${company.id}`,
        title: `${company.name}${span ? ` (${span})` : ""}`,
        intro: `Your time at ${company.name}: the role, what you owned, the numbers.`,
        nodeIds: [company.id, ...members.slice(0, 4)],
        facets: ERA_FACETS,
        openPrompt: null,
        attachKind: "project",
        budget: pacing.questionsPerChapter,
        leadProbe: null,
      });
    }
    if (!companies.length) {
      chapters.push({
        key: "eras",
        title: "Career eras",
        intro: "A quick sweep of where you've worked, latest first.",
        nodeIds: [],
        facets: ERA_FACETS,
        openPrompt: "Walk me through where you've worked, latest first: company, years, your title, and the one system or team you're known for there.",
        attachKind: "employer",
        budget: pacing.questionsPerChapter,
        leadProbe: null,
      });
    }
  }

  const templates = profile === "early_career" ? EARLY_CHAPTERS : profile === "mid_career" ? MID_CHAPTERS : SENIOR_CHAPTERS;
  for (const template of templates) {
    // Projects may be met again (a flagship's incident), but a chapter never repeats one inside itself.
    const reuse = template.key === "tradeoffs" || template.key === "incidents";
    const nodeIds = template.kinds.length ? pickNodes(snapshot, template.kinds, template.maxNodes ?? 4, reuse ? new Set() : used) : [];
    if (!reuse) for (const id of nodeIds) used.add(id);
    if (!nodeIds.length && !template.openPrompt) continue;
    chapters.push(toChapter(template, nodeIds));
  }
  return chapters;
}

// ---------------------------------------------------------------- knowledge state

const YEAR = /\b(19|20)\d{2}\b/g;
/** True when the text holds a number that is not just a year. */
export function hasMetricText(text: string): boolean {
  return /\d/.test(text.replace(YEAR, ""));
}

/**
 * How much of a node the graph already holds from the owner, 0..1: the
 * knowledge-tracing state of the Dialogue-KT idea, read from the graph so it
 * survives restarts. Owner-confirmed evidence, answered facets and an
 * owner-confirmed state raise it; crawled evidence barely does. Capped below
 * 1 so a well-known node can still win on a high-value gap.
 */
export function knowledgeState(snapshot: GraphSnapshot, nodeId: number): number {
  const node = snapshot.nodes.find((item) => item.id === nodeId);
  if (!node) return 0;
  const own = snapshot.evidence.filter((item) => item.target === `node:${nodeId}`);
  const confirmed = own.filter((item) => item.ownerConfirmed).length;
  const answered = snapshot.facets.filter((facet) => facet.nodeId === nodeId && facet.status === "answered").length;
  const state = 0.1 + Math.min(confirmed, 3) * 0.12 + Math.min(answered, 5) * 0.08 + (node.confirmationState === "owner_confirmed" ? 0.15 : 0) + Math.min(own.length - confirmed, 4) * 0.02;
  return Math.min(0.9, Math.round(state * 100) / 100);
}

// ---------------------------------------------------------------- gap probes

export const GAP_KINDS = ["ambiguous_claim", "missing_metric", "unlinked_transfer", "stale_skill", "unconfirmed", "missing_facet"] as const;
export type GapKind = (typeof GAP_KINDS)[number];

/** How much resolving each kind of gap is worth to drafts and resumes. */
export const GAP_VALUE: Record<GapKind, number> = {
  ambiguous_claim: 5,
  missing_metric: 4,
  unlinked_transfer: 3,
  stale_skill: 3,
  unconfirmed: 2,
  missing_facet: 1,
};

export interface GapProbe {
  nodeId: number;
  nodeName: string;
  /** The facet an answer is saved under; null for a probe that is not a facet (freshness, transfer, ambiguity). */
  facet: CareerFacet | null;
  probe: InterviewProbeKind;
  gap: GapKind;
  /** GAP_VALUE x (1 - knowledge state), plus the chapter's lead and facet-order bonuses. Higher asks first. */
  value: number;
  /** Why this question now, in a few words. */
  reason: string;
  text: string;
  /** A conflict: the readings to choose between. */
  choices?: string[];
}

/** A probe already asked this session, so it is not asked twice: `<nodeId>:<probe>:<facet|->`. */
export const probeKey = (nodeId: number, probe: string, facet: CareerFacet | null) => `${nodeId}:${probe}:${facet ?? "-"}`;

const WORK_KINDS: CareerNodeKind[] = ["project", "employer", "client", "role"];
const SKILL_KINDS: CareerNodeKind[] = ["skill", "concept", "methodology", "coursework", "certification"];

function facetQuestion(node: SnapshotNode, facet: CareerFacet, profile: CareerDepthProfile): string {
  const n = node.name;
  const early = profile === "early_career";
  switch (facet) {
    case "summary":
      return node.summary
        ? `I have ${n} as: "${node.summary.slice(0, 200)}". Is that right? Correct it or add who it was for.`
        : early
          ? `In a sentence or two, what was ${n} and what did you do in it?`
          : `What was ${n}, who was it for, and what problem did it solve?`;
    case "role":
      return early ? `What was your part in ${n}: what did you build or own yourself?` : `What did you own on ${n}: scope, people led, services, budget?`;
    case "architecture":
      return `How was ${n} put together? The main components, how they talked, and where the data lived.`;
    case "stack":
      return early ? `Which languages, frameworks and tools did you use on ${n}?` : `What was the stack on ${n}, which versions, and what did you pick each over?`;
    case "scale":
      return `How big did ${n} get? Users, requests per second, data volume, team size, uptime.`;
    case "decisions":
      return `What was the hardest call on ${n}? What did you weigh it against, and would you make it again?`;
    case "outcomes":
      return early ? `What came out of ${n}? A grade, a demo, users, a prize, something measurable.` : `What changed because of ${n}? Put numbers on it if you can: before and after, money, latency, users.`;
    case "links":
      return `Is ${n} live anywhere, or written up? Links to the app, repo, store listing or a write-up.`;
    case "domain":
      return `What industry or domain was ${n} in, and does the experience carry over to another one?`;
    case "dates":
      return SKILL_KINDS.includes(node.kind)
        ? `When did you use ${n}, and which versions? When did you last use it for real?`
        : `When did ${n} start and end, roughly?`;
  }
}

function leadQuestion(node: SnapshotNode, probe: InterviewProbeKind): string | null {
  const n = node.name;
  switch (probe) {
    case "failure":
      return `What broke on ${n}? The worst incident or bottleneck, how you found it, and what you changed after.`;
    case "scale":
      return node.kind === "role" || node.kind === "employer"
        ? `How big was what you owned at ${n}? People, teams, budget, systems, and how that grew.`
        : `How big did ${n} get, and what did it take to keep it up at that size?`;
    case "comparison":
      return `On ${n}, what was a call you made between two real options? What did you weigh, what did it cost, and what would you pick today?`;
    case "transfer":
      return null;
    default:
      return null;
  }
}

function linkedNames(snapshot: GraphSnapshot, nodeId: number, relations: CareerEdgeRelation[], direction: "out" | "in"): SnapshotNode[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  return snapshot.edges
    .filter((edge) => relations.includes(edge.relation) && (direction === "out" ? edge.fromId === nodeId : edge.toId === nodeId))
    .map((edge) => byId.get(direction === "out" ? edge.toId : edge.fromId))
    .filter((node): node is SnapshotNode => Boolean(node));
}

/** A conflict on a node, asked as a choice between its readings. Date conflicts are saved on the `dates` facet, so an answer settles them for good. */
export interface ConflictProbe {
  text: string;
  /** The readings the owner picks between (or corrects). */
  choices: string[];
  facet: CareerFacet | null;
}

/**
 * Two dated readings of the node disagree, or the owner's answers disagree
 * with a source: quote both as choices. Null when nothing conflicts, or the
 * owner already answered the node's dates.
 */
export function conflictProbe(
  node: Pick<SnapshotNode, "id" | "name" | "attributes">,
  evidence: GraphSnapshot["evidence"],
  facets: GraphSnapshot["facets"] = [],
): ConflictProbe | null {
  const variants = node.attributes.dateVariants;
  const datesAnswered = facets.some((facet) => facet.nodeId === node.id && facet.facet === "dates");
  if (Array.isArray(variants) && new Set(variants.map(String)).size > 1 && !datesAnswered) {
    const choices = [...new Set(variants.map(String))].slice(0, 3);
    return { text: `Your sources disagree on the dates for ${node.name}: ${choices.join(" or ")}. Which is right?`, choices, facet: "dates" };
  }
  const own = evidence.filter((item) => item.target === `node:${node.id}`);
  const doubting = own.find((item) => !item.proposal && (item.stance === "denies" || item.stance === "unclear"));
  const backing = own.find((item) => item.stance === null && item.sourceKind !== "owner" && item.sourceKind !== "answer");
  if (doubting && backing) {
    const choices = [backing.passage.slice(0, 140), doubting.passage.slice(0, 140)];
    return {
      text: `Your ${backing.sourceKind} says "${choices[0]}", but an answer of yours reads "${choices[1]}". Which is it, and what's the accurate version?`,
      choices,
      facet: null,
    };
  }
  return null;
}

export interface RankGapProbesInput {
  profile: CareerDepthProfile;
  /** The nodes to consider (a chapter's). */
  nodeIds: number[];
  /** Facets the chapter asks, in its order. */
  facets: CareerFacet[];
  /** Probe keys already asked this session (`probeKey`). */
  asked?: ReadonlySet<string>;
  leadProbe?: InterviewProbeKind | null;
  now?: Date | string;
}

/**
 * Every open gap on the given nodes, best question first. Each is scored
 * GAP_VALUE[gap] x (1 - knowledgeState(node)), with a bonus for the
 * chapter's lead probe and for earlier facets in the chapter's order.
 * Probes already asked (`asked`) and facets answered or skipped are left
 * out. Nothing here writes; nothing here reads an absence as a "no".
 */
export function rankGapProbes(snapshot: GraphSnapshot, input: RankGapProbesInput): GapProbe[] {
  const asked = input.asked ?? new Set<string>();
  const now = input.now ?? new Date();
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const domains = snapshot.nodes.filter((node) => node.kind === "domain");
  const probes: GapProbe[] = [];
  // A facet asked once (by any probe) is not asked again in this session.
  const askedFacets = new Set([...asked].map((key) => key.split(":")).filter((parts) => parts[2] !== "-").map((parts) => `${parts[0]}:${parts[2]}`));
  const push = (node: SnapshotNode, facet: CareerFacet | null, probe: InterviewProbeKind, gap: GapKind, reason: string, text: string, bonus = 0, choices?: string[]) => {
    if (asked.has(probeKey(node.id, probe, facet))) return;
    if (facet && askedFacets.has(`${node.id}:${facet}`)) return;
    const unknown = 1 - knowledgeState(snapshot, node.id);
    const lead = input.leadProbe && probe === input.leadProbe ? 2 : 0;
    probes.push({ nodeId: node.id, nodeName: node.name, facet, probe, gap, value: Math.round((GAP_VALUE[gap] * unknown + lead + bonus) * 100) / 100, reason, text, ...(choices ? { choices } : {}) });
  };

  for (const id of input.nodeIds) {
    const node = byId.get(id);
    if (!node) continue;
    const facets = new Map(snapshot.facets.filter((facet) => facet.nodeId === id).map((facet) => [facet.facet, facet]));
    const open = (facet: CareerFacet) => !facets.has(facet);
    const work = WORK_KINDS.includes(node.kind);

    const conflict = conflictProbe(node, snapshot.evidence, snapshot.facets);
    if (conflict) push(node, conflict.facet, "ambiguity", "ambiguous_claim", "sources disagree", conflict.text, 0, conflict.choices);

    if (work) {
      const outcomes = linkedNames(snapshot, id, ["achieved"], "out").map((item) => item.name);
      const answers = [...facets.values()].flatMap((facet) => (facet.value ? [facet.value] : []));
      if (![...outcomes, ...answers].some(hasMetricText)) {
        const facet: CareerFacet = input.facets.includes("outcomes") || !input.facets.includes("scale") ? "outcomes" : "scale";
        if (open(facet)) push(node, facet, "metric", "missing_metric", "no numbers yet", facetQuestion(node, facet, input.profile));
      }
      if (input.leadProbe && input.leadProbe !== "transfer") {
        const text = leadQuestion(node, input.leadProbe);
        if (text) push(node, input.facets[0] ?? null, input.leadProbe, input.leadProbe === "failure" ? "missing_facet" : "missing_metric", `chapter lead: ${input.leadProbe}`, text);
      }
      const inDomain = linkedNames(snapshot, id, ["in_domain"], "out");
      const transfers = linkedNames(snapshot, id, ["cross_knowledge", "transfers_to"], "out");
      const other = domains.find((domain) => !inDomain.some((item) => item.id === domain.id) && !transfers.some((item) => item.id === domain.id));
      if (inDomain.length && !transfers.length && other) {
        push(
          node,
          null,
          "transfer",
          "unlinked_transfer",
          `${inDomain[0]!.name} work with no transfer recorded`,
          `${node.name} was ${inDomain[0]!.name} work. Does what you did there carry over to ${other.name}? If so, what exactly transfers, and why?`,
        );
      }
    }

    if (SKILL_KINDS.includes(node.kind) || node.kind === "domain") {
      const practiced = [...linkedNames(snapshot, id, ["uses_skill"], "in"), ...linkedNames(snapshot, id, ["practiced_in"], "out")];
      const transfers = linkedNames(snapshot, id, ["transfers_to", "cross_knowledge"], "out");
      if (node.kind !== "domain") {
        const freshness = computeFreshness(node, now);
        if (freshness.rusty) {
          push(
            node,
            null,
            "freshness",
            "stale_skill",
            freshness.daysSince !== null ? `last used ${Math.round(freshness.daysSince / 365)}y ago` : "marked rusty",
            `When did you last use ${node.name} for real? Is it still something you'd take a job on, or rusty now?`,
          );
        } else if (freshness.score === null && practiced.length) {
          push(node, null, "freshness", "stale_skill", "no last-used date", `When did you last use ${node.name}, and how fluent are you today: exposure, working, proficient or architect level?`, -1);
        }
        if (!practiced.length && (node.kind === "coursework" || node.kind === "concept" || node.kind === "certification")) {
          push(node, null, "transfer", "unlinked_transfer", "never applied anywhere yet", `Where have you actually used ${node.name}: a project, an internship, a hackathon? What did you build with it?`);
        } else if (practiced.length && !transfers.length && domains.length) {
          const domainsOfWork = new Set(practiced.flatMap((item) => linkedNames(snapshot, item.id, ["in_domain"], "out").map((domain) => domain.id)));
          const other = domains.find((domain) => !domainsOfWork.has(domain.id));
          if (other && (input.leadProbe === "transfer" || domainsOfWork.size > 0)) {
            push(node, null, "transfer", "unlinked_transfer", "no transfer recorded", `Would your ${node.name} experience carry over to ${other.name}? What transfers, and what would you need to learn?`);
          }
        }
      }
    }

    if (node.confirmationState !== "owner_confirmed" && !snapshot.evidence.some((item) => item.target === `node:${id}` && item.ownerConfirmed)) {
      if (node.summary && open("summary") && (input.facets.includes("summary") || input.facets.length === 0 || work)) {
        push(node, "summary", "confirm", "unconfirmed", "crawled, never confirmed", facetQuestion(node, "summary", input.profile));
      }
    }

    input.facets.forEach((facet, index) => {
      if (!open(facet)) return;
      if (facet === "summary" && node.summary && node.confirmationState !== "owner_confirmed") return; // the confirm probe above covers it
      if (facet === "dates" && !SKILL_KINDS.includes(node.kind) && dateField(node, "start")) return;
      push(node, facet, "gap", "missing_facet", `not covered: ${facet}`, facetQuestion(node, facet, input.profile), (input.facets.length - index) * 0.05);
    });
  }
  // One question per node and facet: keep the best-scoring probe for each.
  const best = new Map<string, GapProbe>();
  for (const probe of probes.sort((a, b) => b.value - a.value || a.nodeId - b.nodeId)) {
    const key = `${probe.nodeId}:${probe.facet ?? probe.probe}`;
    if (!best.has(key)) best.set(key, probe);
  }
  return [...best.values()];
}

// ---------------------------------------------------------------- voice

export const INTERVIEW_CONTROLS = ["keep_going", "skip_chapter", "wrap_up"] as const;
export type InterviewControl = (typeof INTERVIEW_CONTROLS)[number];

export interface ParsedTranscript {
  /** The cleaned answer; empty when the transcript was only a control. */
  text: string;
  control: InterviewControl | null;
  /** How many filler words and stutters were dropped. */
  removed: number;
}

const CONTROL_PATTERNS: Array<[InterviewControl, RegExp]> = [
  ["wrap_up", /(?:^|[.!?,;]\s*)(?:ok(?:ay)?[, ]+)?(?:let'?s\s+)?(?:wrap(?:\s+it)?\s+up|that'?s\s+(?:all|it)(?:\s+for\s+(?:now|today))?|i'?m\s+done(?:\s+for\s+(?:now|today))?|end\s+(?:the\s+)?interview|stop\s+(?:here|now|the\s+interview))[.!]?\s*$/i],
  ["skip_chapter", /(?:^|[.!?,;]\s*)(?:ok(?:ay)?[, ]+)?(?:let'?s\s+)?(?:skip\s+(?:this|the)\s+(?:chapter|section)|next\s+(?:chapter|section)|move\s+on\s+to\s+the\s+next\s+(?:chapter|section))[.!]?\s*$/i],
  ["keep_going", /(?:^|[.!?,;]\s*)(?:ok(?:ay)?[, ]+)?(?:keep\s+going|go\s+on|carry\s+on|next\s+question|continue)[.!]?\s*$/i],
];

/**
 * Cleans a voice transcript (a push-to-talk chunk, or a pasted or uploaded
 * memo transcript, including SRT/VTT): drops cue numbers, timestamps,
 * speaker labels, filler words and repeated words, and reads a trailing
 * "keep going", "skip chapter" or "wrap up" as a control. The owner's words
 * are otherwise kept as said.
 */
export function parseVoiceTranscript(raw: string): ParsedTranscript {
  let removed = 0;
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && line !== "WEBVTT" && !/^\d+$/.test(line) && !/^(NOTE|STYLE|REGION)\b/.test(line))
    .filter((line) => !/^\[?\(?\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?\)?\]?\s*-->\s*\d{1,2}:\d{2}/.test(line))
    .map((line) => line.replace(/^[\[(]?\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?[\])]?\s*/, "").replace(/^(speaker\s*\d+|speaker_\d+|spk_?\d+|me|owner|interviewee|you)\s*:\s*/i, ""))
    .filter(Boolean);
  let text = lines.join(" ").replace(/\s+/g, " ").trim();
  text = text.replace(/(^|[\s,.;!?])(?:u+m+|u+h+|e+r+m+|e+r+|a+h+|h+m+|mm+)(?=[\s,.;!?]|$)[,]?/gi, (_, lead: string) => {
    removed++;
    return lead;
  });
  text = text.replace(/\byou know,\s*/gi, () => {
    removed++;
    return "";
  });
  text = text.replace(/\b(\w+)(\s+\1\b)+/gi, (match, word: string) => {
    if (/^\d+$/.test(word)) return match; // "10 10" may be real
    removed += match.split(/\s+/).length - 1;
    return word;
  });
  text = text.replace(/\s+([,.;!?])/g, "$1").replace(/([,.;!?]){2,}/g, "$1").replace(/^[\s,.;]+/, "").replace(/\s+/g, " ").trim();

  let control: InterviewControl | null = null;
  for (const [kind, pattern] of CONTROL_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    control = kind;
    text = text.slice(0, match.index).replace(/[\s,;]+$/, "").trim();
    if (text && !/[.!?]$/.test(text)) text += ".";
    break;
  }
  return { text, control, removed };
}
