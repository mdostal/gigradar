"use server";

// Server actions for the interview rounds of one application (#298). Thin:
// the rules live in src/lib/apply/interview-rounds.ts, round-debrief.ts and
// round-prep.ts, the same calls the MCP tools make. Each action returns the
// application's rounds as they now are, so the panel shows what was stored.
import { revalidatePath } from "next/cache";
import { actionErr, actionOk, type ActionResult } from "@/lib/actions/result";
import { emailRoundCallBriefing } from "@/lib/apply/call-briefing-service";
import { addRound, ingestInvite, updateRound } from "@/lib/apply/interview-rounds";
import { recordDebrief, type DebriefQuestion } from "@/lib/apply/round-debrief";
import { prepareRound } from "@/lib/apply/round-prep";
import { resolveLlmCredential } from "@/lib/config/env-store";
import { readRawConfig } from "@/lib/config/save";
import { ConfigSchema } from "@/lib/config/schema";
import { parseCalendarInvite } from "@/lib/inbox/interview-invite";
import { deleteInterviewRound, getInterviewRound, listInterviewRounds } from "@/lib/store";
import type { RoundOutcome, RoundPerson, RoundType, StoredInterviewRound } from "@/lib/store";
import { enterProfile } from "@/lib/store/profile-context";
import { renderedProfile } from "@/app/profile-binding";

const MISSING_LLM_KEY = "gigradar: no LLM key is set — add one on /config before generating a round's prep packet.";
const MAX_INVITE_CHARS = 300_000;

export interface RoundFormInput {
  type: RoundType;
  /** Wall-clock time in `timeZone` ("2026-12-10T09:30"), or null for a round with no time yet. */
  startsAt: string | null;
  timeZone: string | null;
  people: RoundPerson[];
  link: string | null;
}

function refreshed(gigKey: string): ActionResult<StoredInterviewRound[]> {
  revalidatePath("/pipeline");
  revalidatePath("/");
  revalidatePath(`/gigs/${encodeURIComponent(gigKey)}/interview`);
  return actionOk(listInterviewRounds({ gigKey }));
}

/** Adds a round (no `roundId`) or changes one. */
export async function saveRoundAction(gigKey: string, roundId: number | null, form: RoundFormInput): Promise<ActionResult<StoredInterviewRound[]>> {
  enterProfile(await renderedProfile());
  try {
    const fields = { ...form, timeZone: form.startsAt ? form.timeZone : null };
    if (roundId === null) addRound(gigKey, fields);
    else gigKey = updateRound(roundId, fields).round.gigKey;
  } catch (e) {
    return actionErr(e);
  }
  return refreshed(gigKey);
}

/** Creates or updates the round a calendar invite (.ics text) is about. */
export async function ingestInviteAction(gigKey: string, ics: string): Promise<ActionResult<StoredInterviewRound[]>> {
  enterProfile(await renderedProfile());
  try {
    if (ics.length > MAX_INVITE_CHARS) throw new Error("That file is too large to be a calendar invite.");
    const raw = readRawConfig() as { applyProfile?: { email?: unknown } } | undefined;
    const own = typeof raw?.applyProfile?.email === "string" ? [raw.applyProfile.email] : [];
    const invite = parseCalendarInvite(ics, { exclude: own });
    if (!invite) throw new Error("That file holds no calendar event.");
    ingestInvite(gigKey, invite, { source: "calendar" });
  } catch (e) {
    return actionErr(e);
  }
  return refreshed(gigKey);
}

/** Records how a round went and what was asked; answered questions go to answer memory. */
export async function recordDebriefAction(
  roundId: number,
  debrief: { notes: string | null; outcome: RoundOutcome | null; questions: DebriefQuestion[] },
): Promise<ActionResult<StoredInterviewRound[]>> {
  enterProfile(await renderedProfile());
  try {
    return refreshed(recordDebrief(roundId, debrief).round.gigKey);
  } catch (e) {
    return actionErr(e);
  }
}

/** Generates and stores the round's own prep packet. */
export async function generateRoundPrepAction(roundId: number): Promise<ActionResult<StoredInterviewRound[]>> {
  enterProfile(await renderedProfile());
  const round = getInterviewRound(roundId);
  if (!round) return actionErr(new Error(`No interview round with id ${roundId}`));
  const credential = resolveLlmCredential();
  if (!credential) return actionErr(new Error(MISSING_LLM_KEY));
  const config = ConfigSchema.safeParse(readRawConfig());
  if (!config.success) {
    return actionErr(new Error("gigradar config: your saved configuration is incomplete or invalid — check /config before generating a round's prep packet."));
  }
  try {
    await prepareRound(roundId, config.data, credential);
  } catch (e) {
    return actionErr(e);
  }
  return refreshed(round.gigKey);
}

export async function deleteRoundAction(roundId: number): Promise<ActionResult<StoredInterviewRound[]>> {
  enterProfile(await renderedProfile());
  const round = getInterviewRound(roundId);
  if (!round) return actionErr(new Error(`No interview round with id ${roundId}`));
  deleteInterviewRound(roundId);
  return refreshed(round.gigKey);
}

/** Emails the round's call openers, cheatsheet, and notes links strictly to the operator's linked mailbox. */
export async function emailCallBriefingAction(
  roundId: number,
  baseUrl?: string | null,
): Promise<ActionResult<{ deliveredTo: string; messageId: string; notesUrl: string }>> {
  enterProfile(await renderedProfile());
  try {
    return actionOk(await emailRoundCallBriefing(roundId, { baseUrl }));
  } catch (e) {
    return actionErr(e);
  }
}
