// MCP tools for the live career interviewer (PANT-2019): a multi-turn
// conversation over the Career Knowledge Graph that asks only about its thin
// spots and writes each answer into the graph as the owner says it. The
// calling agent holds the conversation: it shows the brief and questions,
// relays the owner's words, and passes what it read out of them as
// `extracted`. The core picks the questions and makes the graph writes.
//
// PANT-2179: `depthProfile` runs the adaptive whole-career interview
// (chapters planned for the owner's career depth), answers may come as voice
// transcripts with spoken controls, and by default what the agent extracts
// is staged as proposals the owner confirms or rejects
// (confirm_interview_proposals, or `confirm`/`reject` on the other tools).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  completeCareerInterview,
  continueCareerInterview,
  decideInterviewProposals,
  getCareerInterview,
  listCareerInterviews,
  startCareerInterview,
  suggestInterviewTopics,
  switchCareerInterviewTopic,
} from "../../lib/career-graph/live-interview.js";
import { CAREER_DEPTH_PROFILES, CAREER_NODE_KINDS, FLUENCY_TIERS, INTERVIEW_CONTROLS } from "../../lib/store/career-graph.js";
import { INTERVIEW_MODALITIES, INTERVIEW_STATUSES } from "../../lib/store/career-interviews.js";
import { READ_ONLY, WRITE, runTool } from "../tool-kit.js";

const kind = z.enum(CAREER_NODE_KINDS);
const id = z.number().int().positive();
const topicFields = {
  topic: z.string().trim().min(1).optional().describe('Free text: a project, employer, skill or requirement ("Kafka", "the billing rewrite").'),
  nodeId: id.optional().describe("A career graph node to dig into."),
  suggestionKey: z.string().trim().min(1).optional().describe("A `key` from suggest_interview_topics."),
  origin: z.enum(["owner", "agent"]).optional().describe('Who asked for it: "owner" (default) or "agent".'),
  depthProfile: z
    .enum(["auto", ...CAREER_DEPTH_PROFILES])
    .optional()
    .describe(
      "Run the adaptive whole-career interview instead of one topic: `auto` detects the career depth from the graph's dated roles; `early_career` (coursework, capstone, internships, concepts; about 5 minutes), `mid_career`, or `staff_exec` (era sweep, flagship systems, metrics, trade-offs, leadership, incidents, boundaries; 45 minutes or more). Not combined with nodeId or suggestionKey.",
    ),
  modality: z.enum(INTERVIEW_MODALITIES).optional().describe("How the owner will answer (text, voice, mixed); set from the answers when not given."),
  confirmation: z
    .enum(["staged", "immediate"])
    .optional()
    .describe("`staged` (default): what you extract is saved as `proposed`, one proposal per fact, until the owner confirms it. `immediate`: saved owner-confirmed at once."),
};
const decisions = {
  confirm: z
    .union([z.literal("all"), z.array(id).min(1)])
    .optional()
    .describe('Proposals the owner confirmed: their ids, or "all" pending. They become owner_confirmed.'),
  reject: z.array(id).min(1).optional().describe("Proposals the owner rejected: what they staged is removed."),
};

const extracted = z
  .object({
    summary: z.string().trim().min(1).optional().describe("The node's corrected summary, when the owner corrected or restated it (a plain \"yes\" leaves the summary as is)."),
    skills: z
      .array(z.object({ name: z.string().trim().min(1), version: z.string().trim().min(1).optional(), start: z.string().optional(), end: z.string().optional() }))
      .optional()
      .describe("Skills the owner named, with a version and its date range when they gave one."),
    links: z.array(z.object({ url: z.string().trim().min(1), provider: z.string().optional() })).optional().describe("Deployment or write-up URLs (URLs in the answer text are picked up anyway)."),
    domains: z
      .array(z.object({ name: z.string().trim().min(1), transferable: z.boolean().optional(), rationale: z.string().optional() }))
      .optional()
      .describe("Industries the work was in. `transferable: true` saves a cross_knowledge edge and needs the owner's rationale."),
    outcomes: z.array(z.string().trim().min(1)).optional().describe("Results the owner stated, ideally with numbers."),
    claims: z.array(z.string().trim().min(1)).optional().describe("Other facts the owner stated about the node, one per item."),
    related: z
      .array(z.object({ kind, name: z.string().trim().min(1), summary: z.string().optional() }))
      .optional()
      .describe("Other projects, employers or clients the answer names, linked to the node."),
    lastPracticedAt: z.string().trim().min(4).optional().describe("Skill nodes: when the owner last used it (a freshness confirmation), ISO date or year-month."),
    fluencyTier: z.enum(FLUENCY_TIERS).optional().describe("Skill nodes: how fluent the owner says they still are."),
  })
  .optional()
  .describe(
    "What you read out of the owner's answer; pass only what the owner actually said. In a staged interview each item becomes a proposal the owner confirms or rejects; in an immediate one it is saved owner-confirmed.",
  );

export function registerCareerInterviewTools(server: McpServer) {
  server.registerTool(
    "suggest_interview_topics",
    {
      title: "Suggest career interview topics",
      description:
        "What to interview the owner about next, highest priority first: paused interviews to resume, draft sentences the grounding review flagged as unbacked (`unverified-negative`, `unsourced`) with the requirement they name, then the career graph's thinnest nodes (unanswered facets, unconfirmed inferences, no numbers, no version timeline). Pass a `key` to start_career_interview. Writes nothing.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional() },
      annotations: READ_ONLY,
    },
    ({ limit }) => runTool(() => suggestInterviewTopics({ limit })),
  );
  server.registerTool(
    "list_career_interviews",
    {
      title: "List career interviews",
      description:
        "Live career interviews, most recently touched first, with status (active, paused, completed), turn, graph-change and pending-proposal counts and the question each is waiting on. With `sessionId`: that interview with its full conversation, each turn's graph changes and every proposal it staged. Writes nothing.",
      inputSchema: { status: z.enum(INTERVIEW_STATUSES).optional(), sessionId: id.optional() },
      annotations: READ_ONLY,
    },
    ({ status, sessionId }) => runTool(() => (sessionId !== undefined ? getCareerInterview(sessionId) : listCareerInterviews({ status }))),
  );
  server.registerTool(
    "start_career_interview",
    {
      title: "Start a live career interview",
      description:
        "Opens a multi-turn interview on a topic (`nodeId`, free-text `topic`, a `suggestionKey`, or with none of them the top suggestion), pausing the active one. With `depthProfile` it is the adaptive whole-career interview instead: the owner is placed by career depth (returned as `depth`, with the signals) and asked chapter by chapter (`chapter`), each question the gap worth most (an ambiguous claim, a missing number, an unlinked transferable skill, a skill to confirm is still fresh). Returns a grounded brief of what the graph already holds to show the owner first, and the first question. Relay the owner's reply with continue_career_interview.",
      inputSchema: topicFields,
      annotations: WRITE,
    },
    (input) => runTool(() => startCareerInterview(input)),
  );
  server.registerTool(
    "continue_career_interview",
    {
      title: "Answer the career interview's question",
      description:
        "Takes the owner's reply to the pending question (typed `answer`, or a voice `transcript`). Their words are saved at once as owner-confirmed evidence and the facet answer (`savedToGraph`). What you `extracted` (skills and versions, links, domains, cross_knowledge, outcomes, claims, freshness) is, in a staged interview, returned as `proposals` written `proposed` with provenance `interview:<session>`: show them and pass the owner's verdict as `confirm`/`reject` (here, or with confirm_interview_proposals); in an immediate one it is saved owner-confirmed. Returns the next question: a follow-up on numbers, why, alternatives or failure modes, or the next gap. A question with `choices` is a conflict between sources: offer the owner those readings to pick from. A fact the owner already confirmed is not asked again. `control`: `keep_going` (next question), `skip_chapter`, `wrap_up` (save and complete); a spoken one in the transcript works too. `skip` stops a question coming back and is never read as a no. If the owner says the saved diff is wrong, call again with `retractLast` (and their corrected answer): the last turn's changes and proposals are undone. A question with no node yet (a draft blocker, a chapter's opening question) needs `attachTo` or `nodeId` to save anything. A paused interview is resumed.",
      inputSchema: {
        sessionId: id,
        answer: z.string().trim().min(1).optional().describe("The owner's answer, in their words."),
        transcript: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("The answer as a voice transcript (push-to-talk, or a pasted or uploaded memo; plain text, WebVTT or SRT). Fillers are dropped. Not with `answer`."),
        control: z.enum(INTERVIEW_CONTROLS).optional().describe("Steer the interview: keep_going, skip_chapter, wrap_up."),
        ...decisions,
        skip: z.boolean().optional(),
        moveOn: z.boolean().optional().describe("No follow-up on this facet: go to the next thin spot."),
        nodeId: id.optional().describe("Save the answer on this node instead (it joins the interview's focus)."),
        attachTo: z.object({ kind, name: z.string().trim().min(1) }).optional().describe("For a question with no node: the project, role, employer or client the answer is about. Found or added."),
        extracted,
        retractLast: z.boolean().optional().describe("Undo the owner's last turn first and ask its question again."),
      },
      annotations: WRITE,
    },
    (input) => runTool(() => continueCareerInterview(input)),
  );
  server.registerTool(
    "switch_career_interview_topic",
    {
      title: "Switch or pause the career interview",
      description:
        "Pauses the active interview, then resumes a paused one (`resumeSessionId`) or starts one on a new `topic` / `nodeId` / `suggestionKey`. With `pauseOnly`, just pauses. A paused interview keeps its pending question.",
      inputSchema: { ...topicFields, resumeSessionId: id.optional(), pauseOnly: z.boolean().optional() },
      annotations: WRITE,
    },
    (input) => runTool(() => switchCareerInterviewTopic(input)),
  );
  server.registerTool(
    "complete_career_interview",
    {
      title: "Complete a career interview",
      description:
        "Closes an interview (the active one when no `sessionId`) with an optional note. Applies a last `confirm`/`reject` first. Returns everything it saved to the graph, the proposals confirmed and still pending (they stay `proposed` until decided), the gaps left on its nodes and the next suggested topics. A completed interview can't be reopened; start a new one on the topic.",
      inputSchema: { sessionId: id.optional(), note: z.string().trim().min(1).optional(), ...decisions },
      annotations: WRITE,
    },
    (input) => runTool(() => completeCareerInterview(input)),
  );
  server.registerTool(
    "confirm_interview_proposals",
    {
      title: "Confirm or reject interview proposals",
      description:
        "The owner's verdict on facts a staged career interview proposed (the active interview when no `sessionId`): `confirm` (ids, or \"all\") makes their nodes and edges owner_confirmed and applies a held summary or freshness update; `reject` removes what they staged. Works on a completed interview too. Returns what was confirmed, rejected and is still pending.",
      inputSchema: { sessionId: id.optional(), ...decisions },
      annotations: WRITE,
    },
    (input) => runTool(() => decideInterviewProposals(input)),
  );
}
