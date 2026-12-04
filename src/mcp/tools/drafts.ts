import { editedGrounding } from "../../lib/content/review.js";
// Draft and prep-packet tools (PANT-1556): stage a draft, edit it, approve
// or reject it, record that the human submitted it themselves, and the
// interview-prep packet reads/generation. Thin clients of the same src/lib
// calls the dashboard's Server Actions make (src/app/actions.ts).
//
// NO SUBMIT PATH. Approving a draft only changes its status; nothing here
// imports src/lib/submit/, src/lib/apply/autofire.ts, markDraftSubmitting()
// or markDraftFailed(), and no tool calls a SubmitAdapter. Submitting an
// application stays a separate, explicit human step outside MCP.
// mark_draft_submitted records, after the fact, that the user already
// submitted it themselves; it sends nothing. src/mcp/__tests__/
// no-submit-path.test.ts pins all of this.
//
// Config reads use readRawConfig() + ConfigSchema.safeParse(), never
// loadConfig(): drafting needs the profile and apply profile, not resolved
// source secrets. The LLM key comes from resolveLlmCredential() and is only
// ever handed to the src/lib generator, never returned.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { generatePrepPacket } from "../../lib/apply/prep.js";
import { stageApplication } from "../../lib/apply/runner.js";
import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { readRawConfig } from "../../lib/config/save.js";
import { ConfigSchema } from "../../lib/config/schema.js";
import { getDraft, listDrafts, markDraftSubmitted, saveDraft, setDraftStatus } from "../../lib/store/drafts.js";
import { getGig } from "../../lib/store/gigs.js";
import { getInterviewPrep, saveInterviewPrep } from "../../lib/store/prep.js";
import type { DraftStatus, StoredDraft, StoredGig } from "../../lib/store/types.js";
import type { Config, MatchResult } from "../../lib/types.js";
import { DRAFT_KEY_DESCRIPTION, GIG_KEY_DESCRIPTION, READ_ONLY, WRITE, notFound, runTool } from "../tool-kit.js";

/** Same wording as src/app/actions.ts's MISSING_API_KEY_ERROR, so the agent can relay the fix verbatim. */
export const MISSING_API_KEY_ERROR =
  'gigradar apply: no Anthropic API key is set. Enter one in the "Anthropic API key" field on /config, then try again.';

const DRAFT_STATUS_VALUES = ["draft", "approved", "rejected", "submitted", "submitting"] as const satisfies readonly DraftStatus[];

const draftKeySchema = z.string().min(1).describe(DRAFT_KEY_DESCRIPTION);
const resumeIdSchema = z
  .string()
  .optional()
  .describe("A stored resume id (from list_resumes) to ground this in. Omit to use the first stored resume.");

interface GigSummary {
  title: string;
  company?: string;
  url: string;
  sourceId: string;
  tier: StoredGig["tier"];
  status: StoredGig["status"];
}

function gigSummary(gigKey: string): GigSummary | null {
  const gig = getGig(gigKey);
  if (!gig) return null;
  return { title: gig.title, company: gig.company, url: gig.url, sourceId: gig.sourceId, tier: gig.tier, status: gig.status };
}

export type DraftView = StoredDraft & { gig: GigSummary | null };

function withGig(draft: StoredDraft): DraftView {
  return { ...draft, gig: gigSummary(draft.gigKey) };
}

function requireDraft(tool: string, key: string): StoredDraft {
  const draft = getDraft(key);
  if (!draft) throw notFound(tool, "draft", key);
  return draft;
}

function requireGig(tool: string, key: string): StoredGig {
  const gig = getGig(key);
  if (!gig) throw notFound(tool, "gig", key);
  return gig;
}

/** The dashboard's generate-draft/prep preamble: an LLM key, and a config that parses. */
function draftingInputs(what: string): { credential: NonNullable<ReturnType<typeof resolveLlmCredential>>; config: Config } {
  const credential = resolveLlmCredential();
  if (!credential) throw new Error(MISSING_API_KEY_ERROR);
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) {
    throw new Error(`gigradar config: your saved configuration is incomplete or invalid — check /config before generating ${what}.`);
  }
  return { credential, config: parsed.data as Config };
}

export function listDraftsView(status?: DraftStatus): DraftView[] {
  return listDrafts(status ? { status } : {}).map(withGig);
}

export function getDraftView(key: string): DraftView {
  return withGig(requireDraft("get_draft", key));
}

/** generateDraftAction()'s path: stageApplication() writes a fresh draft (status 'draft'). Red-tier gigs are refused by stageApplication() itself. */
export async function generateDraft(key: string, resumeId?: string): Promise<DraftView> {
  const gig = requireGig("generate_draft", key);
  const { credential, config } = draftingInputs("a draft");
  const matchResult: MatchResult = {
    gig,
    pass: true,
    reasons: [],
    score: 1,
    tier: gig.tier,
    matchedProfiles: gig.matchedProfileIds ?? [],
  };
  await stageApplication(matchResult, config, credential, {}, resumeId);
  return withGig(requireDraft("generate_draft", key));
}

/**
 * Edits a draft's cover text and/or answers (merged into the existing
 * answers; an answer set to "" is kept as an empty answer). Only allowed
 * while the draft is still a 'draft': saveDraft() resets the status to
 * 'draft', so editing an approved draft would silently un-approve it, and
 * a submitted draft's text is history.
 */
export function updateDraftContent(key: string, edits: { coverText?: string; answers?: Record<string, string> }): DraftView {
  const draft = requireDraft("update_draft_content", key);
  if (edits.coverText === undefined && edits.answers === undefined) {
    throw new Error("update_draft_content: pass coverText and/or answers to change");
  }
  if (draft.status !== "draft") {
    throw new Error(
      `update_draft_content: draft "${key}" is "${draft.status}"; only a draft in "draft" status can be edited (set_draft_status can't move it back — generate_draft makes a fresh one)`,
    );
  }
  const coverText = edits.coverText ?? draft.content.coverText;
  const answers = { ...draft.content.answers, ...(edits.answers ?? {}) };
  const changed = coverText !== draft.content.coverText || JSON.stringify(answers) !== JSON.stringify(draft.content.answers);
  saveDraft(key, {
    ...draft.content,
    coverText,
    answers,
    ...(changed && draft.content.grounding ? { grounding: editedGrounding() } : {}),
  });
  return withGig(requireDraft("update_draft_content", key));
}

/** Approve or reject. Approving NEVER submits; it only records the user's sign-off. */
export function setDraftReview(key: string, status: "approved" | "rejected"): DraftView {
  const draft = requireDraft("set_draft_status", key);
  if (draft.status === "submitted" || draft.status === "submitting") {
    throw new Error(`set_draft_status: draft "${key}" is already "${draft.status}" and can't be re-reviewed`);
  }
  setDraftStatus(key, status);
  return withGig(requireDraft("set_draft_status", key));
}

/**
 * Records that the user submitted this application themselves (outside
 * gigradar). Marks the draft 'submitted' and the gig 'applied' atomically
 * via markDraftSubmitted(). Sends nothing anywhere.
 */
export function recordDraftSubmitted(key: string): DraftView {
  const draft = requireDraft("mark_draft_submitted", key);
  if (draft.status === "submitting") {
    throw new Error(`mark_draft_submitted: draft "${key}" has an automated submission in flight; check /drafts before recording it`);
  }
  if (draft.status === "submitted") return withGig(draft);
  markDraftSubmitted(key);
  return withGig(requireDraft("mark_draft_submitted", key));
}

export function getPrepPacket(key: string) {
  const prep = getInterviewPrep(key);
  if (!prep) throw notFound("get_prep_packet", "prep packet", key);
  return { ...prep, gig: gigSummary(key) };
}

/** runPrepPacketGeneration()'s path: generate, then persist with saveInterviewPrep(). */
export async function generatePrepPacketFor(key: string, resumeId?: string) {
  const gig = requireGig("generate_prep_packet", key);
  const { credential, config } = draftingInputs("a prep packet");
  const content = await generatePrepPacket(gig, config.profile, config.applyProfile, credential, resumeId);
  saveInterviewPrep(key, content);
  return getPrepPacket(key);
}

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "list_drafts",
    {
      title: "List drafts",
      description:
        "List application drafts (cover text, answers, status, timestamps), each with a short summary of its gig. Optionally filter by status.",
      inputSchema: {
        status: z.enum(DRAFT_STATUS_VALUES).optional().describe("Only drafts in this status. Omit for every draft."),
      },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => listDraftsView(args.status)),
  );

  server.registerTool(
    "get_draft",
    {
      title: "Get draft",
      description: "Fetch one application draft by its gig key, with a short summary of the gig.",
      inputSchema: { key: draftKeySchema },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => getDraftView(args.key)),
  );

  server.registerTool(
    "generate_draft",
    {
      title: "Generate draft",
      description:
        "Write a fresh application draft for a green or yellow gig with the configured LLM (replaces any existing draft for that gig, back in 'draft' status). Needs an Anthropic API key set in /config. Never submits anything.",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION), resumeId: resumeIdSchema },
      annotations: WRITE,
    },
    (args) => runTool(() => generateDraft(args.key, args.resumeId)),
  );

  server.registerTool(
    "update_draft_content",
    {
      title: "Edit draft",
      description:
        "Edit a draft's cover text and/or answers (answers merge into the existing ones by question). Only works while the draft is in 'draft' status. Never submits anything.",
      inputSchema: {
        key: draftKeySchema,
        coverText: z.string().optional().describe("The new cover text, replacing the old one. Omit to keep it."),
        answers: z.record(z.string(), z.string()).optional().describe("Question → answer pairs to set. Omit to keep the answers."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => updateDraftContent(args.key, { coverText: args.coverText, answers: args.answers })),
  );

  server.registerTool(
    "set_draft_status",
    {
      title: "Approve or reject draft",
      description:
        "Approve or reject a draft. Approving only records the user's sign-off: it NEVER submits the application. Submitting is always a separate step the user does themselves.",
      inputSchema: {
        key: draftKeySchema,
        status: z.enum(["approved", "rejected"]).describe("approved or rejected."),
      },
      annotations: WRITE,
    },
    (args) => runTool(() => setDraftReview(args.key, args.status)),
  );

  server.registerTool(
    "mark_draft_submitted",
    {
      title: "Record a submission the user made",
      description:
        "Record that the user already submitted this application themselves, outside gigradar: marks the draft 'submitted' and the gig 'applied'. It sends nothing anywhere. Only call it after the user says they submitted.",
      inputSchema: { key: draftKeySchema },
      annotations: WRITE,
    },
    (args) => runTool(() => recordDraftSubmitted(args.key)),
  );

  server.registerTool(
    "get_prep_packet",
    {
      title: "Get prep packet",
      description: "Fetch the stored interview-prep packet for a gig (talking points, likely questions, resume checks).",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION) },
      annotations: READ_ONLY,
    },
    (args) => runTool(() => getPrepPacket(args.key)),
  );

  server.registerTool(
    "generate_prep_packet",
    {
      title: "Generate prep packet",
      description:
        "Generate and store a fresh interview-prep packet for a gig with the configured LLM (replaces any stored one). Needs an Anthropic API key set in /config.",
      inputSchema: { key: z.string().min(1).describe(GIG_KEY_DESCRIPTION), resumeId: resumeIdSchema },
      annotations: WRITE,
    },
    (args) => runTool(() => generatePrepPacketFor(args.key, args.resumeId)),
  );
}
