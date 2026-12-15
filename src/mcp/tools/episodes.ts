// MCP tools for episodic intake, the consolidation review queue and the
// Career Growth Skill-Bridge (PANT-2180). Intake reads Circleback and git
// into episodes; consolidation stages what they suggest; nothing reaches
// people memory, the content library or the career graph until the owner
// approves it here or in the dashboard (/profile/review).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { findArchetype, computeSkillBridge } from "../../lib/career-growth/skill-bridge.js";
import { loadConfig } from "../../lib/config/load.js";
import { readRawConfig } from "../../lib/config/save.js";
import { decideConsolidationProposals, runConsolidation, stageAgentProposals, type AgentCandidate } from "../../lib/episodes/consolidate.js";
import { consolidationOwner, runEpisodeIntake } from "../../lib/episodes/intake.js";
import {
  CONSOLIDATION_KINDS,
  CONSOLIDATION_STATUSES,
  countConsolidationProposals,
  episodeStats,
  getEpisode,
  listConsolidationProposals,
  listEpisodes,
  upsertEpisode,
  type ConsolidationPayload,
} from "../../lib/store/episodes.js";
import type { Config } from "../../lib/types.js";
import { READ_ONLY, WRITE_IDEMPOTENT, WRITE_OPEN_WORLD, runTool } from "../tool-kit.js";

/** The raw config's episodes/profile/careerGrowth sections: no env: reference is resolved here. */
function rawSections(): Pick<Config, "episodes" | "profile" | "careerGrowth"> {
  const raw = readRawConfig() as Partial<Config>;
  return { episodes: raw.episodes, careerGrowth: raw.careerGrowth, profile: raw.profile ?? ({ name: "" } as Config["profile"]) };
}

const PAYLOAD = z
  .object({ kind: z.enum(CONSOLIDATION_KINDS) })
  .passthrough()
  .describe(
    "The candidate, by kind: person {name, email?, role?, company?}; interaction {personName, personEmail?, company?, interactionKind: call-note|interview|inbound-message|note, summary, occurredAt}; person_fact {personName, personEmail?, company?, fact, occurredAt}; story {title, text, tags, date}; graph_node {nodeKind, name, summary?, fluencyTier?, lastPracticedAt?}; graph_edge {from {kind, name}, to {kind, name}, relation, rationale?}; practice {nodeId, nodeKind, name, lastPracticedAt}.",
  );
const IDS = z.union([z.array(z.number().int().positive()).max(500), z.literal("all")]);

export function registerEpisodeTools(server: McpServer) {
  server.registerTool(
    "sync_episodes",
    {
      title: "Sync episodes (Circleback, git) and consolidate",
      description:
        "Reads new Circleback meetings (incremental from the stored cursor; `full` re-reads all) and the owner's weekly git commit summaries, as configured under `episodes` in config, into episodes, then stages what they suggest in the consolidation queue. Re-running changes nothing: episodes are keyed by meeting id or repo and week, proposals by what they propose. Debrief mail arrives through the mail sweep. Nothing is promoted: review the queue with list_consolidation_proposals.",
      inputSchema: {
        sources: z.array(z.enum(["circleback", "git"])).optional().describe("Which intake to run. Default: every configured one."),
        full: z.boolean().optional().describe("Circleback: ignore the cursor and re-read every meeting (a repair run)."),
        skipConsolidation: z.boolean().optional(),
      },
      annotations: { ...WRITE_OPEN_WORLD, idempotentHint: true },
    },
    // loadConfig() loads .env, so the Circleback key's env: reference resolves; the result never carries it.
    ({ sources, full, skipConsolidation }) => runTool(() => runEpisodeIntake(loadConfig(), { sources, full, skipConsolidation })),
  );
  server.registerTool(
    "ingest_episode",
    {
      title: "Add an episode",
      description:
        "Stores one episode (meeting notes, a debrief, a call summary the owner gives you) keyed by `externalId`; the same id again updates it in place. Set `ownerAuthored` when the words are the owner's own, so stories in it can be proposed. Then run_consolidation or stage_episode_extraction.",
      inputSchema: {
        externalId: z.string().trim().min(1).max(200),
        title: z.string().trim().min(1).max(300),
        body: z.string().trim().min(1).max(200_000),
        occurredAt: z.string().trim().min(4).describe("ISO date or timestamp."),
        participants: z
          .array(z.object({ name: z.string().trim().min(1), email: z.string().trim().optional(), title: z.string().optional(), company: z.string().optional(), owner: z.boolean().optional() }))
          .max(50)
          .optional(),
        source: z.enum(["manual", "loom", "fathom"]).optional(),
        transcript: z.array(z.object({
          speaker: z.string().trim().min(1), text: z.string().min(1),
          startSec: z.number().nonnegative().optional(), endSec: z.number().nonnegative().optional(),
        })).min(1).optional().describe("Speaker-labelled transcript for judge_interview. Identify yourself in participants or configure owner names."),
        ownerAuthored: z.boolean().optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ externalId, title, body, occurredAt, participants, ownerAuthored, transcript, source }) =>
      runTool(() => {
        const { episode, status } = upsertEpisode({
          source: source ?? "manual",
          externalId,
          title,
          body,
          occurredAt: new Date(occurredAt).toISOString(),
          participants,
          metadata: { ownerAuthored: ownerAuthored === true, transcript },
        });
        return { status, episode: { id: episode.id, source: episode.source, externalId: episode.externalId, title: episode.title } };
      }),
  );
  server.registerTool(
    "list_episodes",
    {
      title: "List episodes",
      description: "Episodes the intake holds, newest first, without bodies (get_episode reads one), plus counts by source and how many consolidation has not read yet.",
      inputSchema: {
        source: z.string().trim().min(1).optional().describe("circleback, mail, git or manual."),
        pending: z.boolean().optional().describe("Only episodes consolidation has not read since they changed."),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ source, pending, limit }) =>
      runTool(() => ({
        stats: episodeStats(),
        episodes: listEpisodes({ source, pending })
          .reverse()
          .slice(0, limit ?? 50)
          .map(({ body: _body, contentHash: _hash, ...rest }) => rest),
      })),
  );
  server.registerTool(
    "get_episode",
    {
      title: "Get an episode",
      description: "One episode with its full text and the proposals already staged from it. Read it before stage_episode_extraction: every candidate must quote it.",
      inputSchema: { id: z.number().int().positive() },
      annotations: READ_ONLY,
    },
    ({ id }) =>
      runTool(() => {
        const episode = getEpisode(id);
        if (!episode) throw new Error(`No episode with id ${id}`);
        return { episode, proposals: listConsolidationProposals({ episodeId: id }) };
      }),
  );
  server.registerTool(
    "run_consolidation",
    {
      title: "Consolidate new episodes",
      description:
        "Reads every episode not consolidated since it changed and stages, without a model: new contacts and interactions from participants, the owner's own sentences with a number in them as stories, and skills the owner practised (named in their words, or the languages of their commits). Already staged, approved or dismissed candidates are not staged again. Writes only to the review queue.",
      inputSchema: {},
      annotations: WRITE_IDEMPOTENT,
    },
    () => runTool(() => runConsolidation({ owner: consolidationOwner(rawSections()) })),
  );
  server.registerTool(
    "stage_episode_extraction",
    {
      title: "Stage candidates you read from an episode",
      description:
        "Stages what you extracted from one episode (facts about a person, stories, graph nodes and edges) in the review queue. Each candidate must quote `passage` verbatim from the episode (get_episode), or the whole call is refused. The same candidate twice is staged once. Nothing is written past the queue.",
      inputSchema: {
        episodeId: z.number().int().positive(),
        candidates: z.array(z.object({ payload: PAYLOAD, passage: z.string().trim().min(3).max(2000), label: z.string().trim().min(1).max(300).optional() })).min(1).max(100),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ episodeId, candidates }) =>
      runTool(() =>
        stageAgentProposals(episodeId, candidates as unknown as AgentCandidate[]).map(({ proposal, created }) => ({ id: proposal.id, kind: proposal.kind, label: proposal.label, created })),
      ),
  );
  server.registerTool(
    "list_consolidation_proposals",
    {
      title: "List the consolidation review queue",
      description:
        "Candidates staged from episodes, each with its kind, label, payload, status and provenance (source, external id, episode title and date, the verbatim passage it rests on, and whether rules or an agent proposed it). Defaults to those still proposed. Decide with decide_consolidation_proposals.",
      inputSchema: {
        status: z.enum(CONSOLIDATION_STATUSES).optional().describe("Default proposed."),
        kind: z.enum(CONSOLIDATION_KINDS).optional(),
        episodeId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ status, kind, episodeId, limit }) =>
      runTool(() => ({ counts: countConsolidationProposals(), proposals: listConsolidationProposals({ status: status ?? "proposed", kind, episodeId, limit: limit ?? 100 }) })),
  );
  server.registerTool(
    "decide_consolidation_proposals",
    {
      title: "Approve, edit or dismiss queued candidates",
      description:
        "Applies the owner's review. `edits` replace a candidate's payload (same kind) before it is approved. Approving writes it: a person or interaction to people memory, a story to the content library (as evidence), a node, edge or practice date to the career graph as owner-confirmed with the episode passage as evidence. Dismissing writes nothing and keeps it from being proposed again. Only still-proposed candidates are decided; others are reported. Only call this with the owner's decision.",
      inputSchema: {
        approve: IDS.optional(),
        dismiss: IDS.optional(),
        edits: z.array(z.object({ id: z.number().int().positive(), payload: PAYLOAD, label: z.string().trim().min(1).max(300).optional() })).max(200).optional(),
      },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ approve, dismiss, edits }) =>
      runTool(() => decideConsolidationProposals({ approve, dismiss, edits: edits as Array<{ id: number; payload: ConsolidationPayload; label?: string }> | undefined })),
  );
  server.registerTool(
    "get_skill_bridge",
    {
      title: "Skill-Bridge: career graph vs a target role",
      description:
        "Compares the career graph with a target (a job description's text, stated requirements, or a configured role archetype by name) and sorts every requirement into verified (evidence, fresh), rusty (evidence, stale), bridge (an owner-stated transfers_to / cross_knowledge link from something verified) or delta (nothing in the graph: unknown, never a stated lack), each with its evidence passages. Adds a ranked plan: confirm, refresh, prove the transfer with a small project, or learn. Deterministic: the same graph, target and day give the same report. Writes nothing.",
      inputSchema: {
        archetype: z.string().trim().min(1).optional().describe("A role archetype name from careerGrowth.archetypes in config."),
        title: z.string().trim().max(300).optional(),
        text: z.string().trim().max(50_000).optional().describe("Job description text; skill names are read from it."),
        requirements: z.array(z.object({ name: z.string().trim().min(1), weight: z.number().int().min(1).max(3).optional() })).max(100).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ archetype, title, text, requirements }) =>
      runTool(() => {
        if (archetype) {
          const archetypes = rawSections().careerGrowth?.archetypes ?? [];
          const found = findArchetype(archetypes, archetype);
          if (!found) throw new Error(`No archetype "${archetype}". Configured: ${archetypes.map((a) => a.name).join(", ") || "none"}`);
          return computeSkillBridge({ title: found.name, requirements: [...found.requirements, ...(requirements ?? [])], text });
        }
        if (!text && !requirements?.length) throw new Error("Give an archetype, a job description text or requirements");
        return computeSkillBridge({ title, text, requirements });
      }),
  );
}
