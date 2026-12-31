// Interview pipeline tools (#298): the rounds of each application, the
// invite that creates or updates one, the debrief after it, the prep packet
// per round, and the pipeline of every active conversation. Thin clients of
// src/lib/apply/interview-rounds.ts, round-debrief.ts and round-prep.ts,
// the same calls the dashboard's actions make. None of them contacts a
// company or a job site.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { emailRoundCallBriefing, loadRoundCallBriefing } from "../../lib/apply/call-briefing-service.js";
import { addRound, ingestInvite, listPipeline, updateRound } from "../../lib/apply/interview-rounds.js";
import { recordDebrief } from "../../lib/apply/round-debrief.js";
import { prepareRound, refreshLearning } from "../../lib/apply/round-prep.js";
import { readRawConfig } from "../../lib/config/save.js";
import { parseCalendarInvite } from "../../lib/inbox/interview-invite.js";
import { ROUND_OUTCOMES, ROUND_TYPES, getInterviewRound, listInterviewRounds } from "../../lib/store/interview-rounds.js";
import { decodeCursor, encodeCursor, DEFAULT_LIST_LIMIT, READ_ONLY, WRITE, WRITE_IDEMPOTENT, gigKeySchema, listCursorSchema, listLimitSchema, paginateList, runTool } from "../tool-kit.js";
import { judgeInterview } from "../../lib/episodes/interview-judge.js";
import { acceptLearning, approval, learningPage, getEvaluation, listImprovements, statusSchema, updateImprovement } from "../../lib/store/interview-evaluations.js";
import { draftingInputs } from "./drafts.js";

const roundIdSchema = z.number().int().positive().describe("A round's `id` from list_interview_rounds or list_pipeline.");
const timeSchema = z.string().trim().min(1).describe(
  "Either a time with an offset (\"2026-12-10T15:30:00Z\", \"2026-12-10T09:30:00-06:00\") or wall-clock time in `timeZone` (\"2026-12-10T09:30\").",
);
const zoneSchema = z.string().trim().min(1).describe("IANA time zone the round is scheduled in, e.g. \"America/Chicago\". Required with a time.");
const personSchema = z.object({
  name: z.string().trim().min(1).optional(),
  email: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).optional(),
});

/** The applicant's own address from the saved config, so an invite's attendee list does not record them as someone the round is with. */
function applicantAddresses(): string[] {
  try {
    const email = (readRawConfig() as { applyProfile?: { email?: unknown } } | undefined)?.applyProfile?.email;
    return typeof email === "string" && email.includes("@") ? [email] : [];
  } catch {
    return [];
  }
}

export function registerInterviewTools(server: McpServer): void {
  const episodeId = z.number().int().positive().describe("Recording id from list_episodes.");
  server.registerTool("judge_interview", {
    title: "Score an interview",
    description: "Link a recording to a round and evaluate owner speech using the configured model. Returns the saved evaluation on retry.",
    inputSchema: { episodeId, roundId: roundIdSchema },
    annotations: WRITE,
  }, args => runTool(() => judgeInterview(args.episodeId, args.roundId)));

  server.registerTool("get_interview_evaluation", {
    title: "Read an interview scorecard",
    description: "Read the current recording's rubric, owner evidence and coaching checklist.",
    inputSchema: { episodeId },
    annotations: READ_ONLY,
  }, args => runTool(() => getEvaluation(args.episodeId)));

  server.registerTool("list_interview_improvements", {
    title: "List interview improvements",
    description: "List coaching items by severity, optionally filtered by recording, round or status.",
    inputSchema: { episodeId: episodeId.optional(), roundId: roundIdSchema.optional(), handoffStatus: statusSchema.optional(),
      limit: listLimitSchema, cursor: listCursorSchema },
    annotations: READ_ONLY,
  }, ({ limit, cursor, ...filter }) => runTool(() => paginateList(listImprovements(filter), { limit, cursor })));

  server.registerTool("list_learning_signals", {
    title: "Pull approved interview learning signals",
    description: "Suada SourceItems. Pass next as cursor on the next pull, including after an empty page. External results confer no mastery.",
    inputSchema: { cursor: listCursorSchema, limit: z.number().int().min(1).max(100).optional() },
    annotations: READ_ONLY,
  }, ({ cursor, limit }) => runTool(() => {
    const page = learningPage(cursor ? decodeCursor(cursor) : 0, limit ?? DEFAULT_LIST_LIMIT);
    return { items: page.items, next: encodeCursor(page.last) };
  }));

  server.registerTool("accept_learning_event", {
    title: "Record a learner-approved Suada result",
    description: "Only for approved Suada events. Supply the exact gap sourceRef and concept. Mastery requires verifiedAttempts and passing probability.",
    inputSchema: approval.shape,
    annotations: WRITE_IDEMPOTENT,
  }, args => runTool(() => acceptLearning(args)));

  server.registerTool("update_interview_improvement", {
    title: "Update interview checklist",
    description: "Update an improvement. sent_to_suada exposes stripped learning signals to Suada on its next pull. Only queue with owner approval.",
    inputSchema: { id: z.number().int().positive(), handoffStatus: statusSchema },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id, handoffStatus }) => runTool(() => updateImprovement(id, handoffStatus)));

  server.registerTool("list_pipeline", {
    title: "List the interview pipeline",
    description: "Every active conversation (an application at screen, interview or offer, or with a round still open), each with its rounds and its next step and date. The applicant's own steps come first: rounds to attend, rounds to write up, rounds to schedule.",
    inputSchema: {},
    annotations: READ_ONLY,
  }, () => runTool(() => listPipeline()));

  server.registerTool("list_interview_rounds", {
    title: "List interview rounds",
    description: `The interview rounds on file, for one application or all: type, time with its zone, people, link, outcome, notes, the questions asked and the round's prep packet. Returns { rounds, total, nextCursor } (up to ${DEFAULT_LIST_LIMIT} per page by default; pass cursor from nextCursor to page).`,
    inputSchema: {
      gigKey: gigKeySchema.optional(),
      limit: listLimitSchema,
      cursor: listCursorSchema,
    },
    annotations: READ_ONLY,
  }, ({ gigKey, limit, cursor }) =>
    runTool(() => {
      const page = paginateList(listInterviewRounds(gigKey ? { gigKey } : {}), { limit, cursor });
      return { rounds: page.items.map(refreshLearning), total: page.total, nextCursor: page.nextCursor };
    }));

  server.registerTool("save_interview_round", {
    title: "Add or change an interview round",
    description: "Add a round to an application (pass gigKey and type) or change one (pass roundId). A field left out is kept; null clears it. A time is stored with its zone; a zone given before the time is known is kept, and an end time needs a start time. A round that has happened (its time passed, written up, or advanced) moves the application's stage forward when it shows it got further (never backward); a round still to come moves nothing. Use ingest_interview_invite for a calendar invite.",
    inputSchema: {
      roundId: roundIdSchema.optional(),
      gigKey: gigKeySchema.optional(),
      type: z.enum(ROUND_TYPES).optional().describe("Required for a new round. \"other\" when the type is not known."),
      startsAt: timeSchema.nullable().optional(),
      endsAt: timeSchema.nullable().optional(),
      timeZone: zoneSchema.nullable().optional(),
      people: z.array(personSchema).max(30).optional().describe("Who the round is with. Replaces the stored list."),
      link: z.string().trim().min(1).nullable().optional().describe("The meeting link."),
      outcome: z.enum(ROUND_OUTCOMES).nullable().optional(),
      notes: z.string().nullable().optional(),
    },
    annotations: WRITE,
  }, ({ roundId, gigKey, ...fields }) => runTool(() => {
    if (roundId !== undefined) return updateRound(roundId, fields);
    if (!gigKey || !fields.type) throw new Error("save_interview_round: pass roundId to change a round, or gigKey and type to add one");
    return addRound(gigKey, { ...fields, type: fields.type });
  }));

  server.registerTool("ingest_interview_invite", {
    title: "Record a calendar invite as a round",
    description: "Read a calendar invite (the text of an .ics file) and create the round it is about, or update that round when the same invite was recorded before: a moved time, new attendees, a new link, a cancellation. The time is stored with the invite's zone; an invite with no time that can be placed in a zone leaves the round unscheduled.",
    inputSchema: {
      gigKey: gigKeySchema,
      ics: z.string().min(1).max(300_000).describe("The invite's iCalendar text, starting with BEGIN:VCALENDAR."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ gigKey, ics }) => runTool(() => {
    const invite = parseCalendarInvite(ics, { exclude: applicantAddresses() });
    if (!invite) throw new Error("ingest_interview_invite: the text holds no calendar event");
    const saved = ingestInvite(gigKey, invite, { source: "calendar" });
    return saved ?? { round: null, created: false, stage: null, note: "The invite cancels a round that was never on file; nothing was recorded." };
  }));

  server.registerTool("record_interview_debrief", {
    title: "Record how a round went",
    description: "After a round: the applicant's notes, the outcome when known, and the questions that were asked. Every question given with the applicant's answer is saved to answer memory (category \"interview\"), where the apply engine and later prep recall it; a question with no answer stays on the round. Only record what the applicant said: never write an answer for them.",
    inputSchema: {
      roundId: roundIdSchema,
      notes: z.string().nullable().optional(),
      outcome: z.enum(ROUND_OUTCOMES).nullable().optional(),
      questions: z.array(z.object({
        question: z.string().trim().min(1),
        answer: z.string().nullable().optional().describe("What the applicant answered, in their words."),
        topic: z.string().trim().min(1).nullable().optional().describe("Answer-memory topic to save under. Defaults to one derived from the question."),
      })).max(100).optional(),
    },
    annotations: WRITE_IDEMPOTENT,
  }, ({ roundId, ...debrief }) => runTool(() => recordDebrief(roundId, debrief)));

  server.registerTool("generate_round_prep", {
    title: "Generate a round's prep packet",
    description: "Generate and store the prep packet for one round with the configured LLM (replaces the round's stored one). It is written for that round's type and people and carries forward the notes, outcomes and questions of the application's earlier rounds. Needs an LLM key set in /config.",
    inputSchema: { roundId: roundIdSchema },
    annotations: WRITE,
  }, ({ roundId }) => runTool(async () => {
    if (!getInterviewRound(roundId)) throw new Error(`generate_round_prep: no interview round with id ${roundId}`);
    const { credential, config } = draftingInputs("a round's prep packet");
    return prepareRound(roundId, config, credential);
  }));

  server.registerTool("get_call_cheatsheet", {
    title: "Get call openers, cheatsheet, and calendar/notes links",
    description: "Build the instant-lookup call openers, 1-screen cheatsheet, calendar-ready description text, private Google Calendar URL, private .ics event, and direct links to notes/pre-work for an interview round. Private compensation floors are always stripped.",
    inputSchema: {
      roundId: roundIdSchema,
      baseUrl: z.string().trim().url().optional().describe("GigRadar's address for the links in the briefing text. Defaults to the running dashboard's local name; without one, links are paths only."),
    },
    annotations: READ_ONLY,
  }, ({ roundId, baseUrl }) => runTool(() => {
    const loaded = loadRoundCallBriefing(roundId, { baseUrl });
    return {
      gigKey: loaded.gigKey,
      roundId: loaded.roundId,
      title: loaded.title,
      company: loaded.company,
      links: loaded.links,
      notes: loaded.notes,
      briefingText: loaded.briefingText,
      googleCalendarUrl: loaded.googleCalendarUrl,
      ics: loaded.ics,
    };
  }));

  server.registerTool("email_call_cheatsheet", {
    title: "Email call openers and cheatsheet to self",
    description: "Email the round's call openers, cheatsheet, and direct links to notes/pre-work strictly to the operator's own linked Gmail mailbox (never to external guests). Requires Gmail sending enabled in /config.",
    inputSchema: {
      roundId: roundIdSchema,
      baseUrl: z.string().trim().url().optional().describe("GigRadar's address for the links inside the email. Defaults to the running dashboard's local name; without one, links are paths only."),
      sourceId: z.string().trim().min(1).optional().describe("Optional connected Gmail source id; defaults to the first configured Gmail mailbox."),
    },
    annotations: WRITE,
  }, ({ roundId, baseUrl, sourceId }) => runTool(() => emailRoundCallBriefing(roundId, { baseUrl, sourceId })));
}
