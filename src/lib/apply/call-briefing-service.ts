import { readRawConfig } from "../config/save.js";
import { ConfigSchema } from "../config/schema.js";
import { listConfirmedDraftAnswers } from "../content/answer-sources.js";
import { isMailboxSource } from "../inbox/mailboxes.js";
import { dashboardBaseUrl } from "../local-address.js";
import { getGig, getInterviewPrep, getInterviewRound } from "../store/index.js";
import { listContent } from "../store/content.js";
import type { DbOption } from "../store/gigs.js";
import {
  buildCallBriefingLinks,
  buildGoogleCalendarPrepUrl,
  buildPrivatePrepIcs,
  formatCallBriefing,
  sendSelfCallBriefingEmail,
  type CallBriefingInput,
  type CallBriefingLinks,
} from "./call-briefing.js";
import { learningSummary } from "./round-prep.js";
import { interviewNotes, type InterviewNotes } from "./interview-notes.js";

export interface LoadedCallBriefing {
  gigKey: string;
  roundId: number;
  title: string;
  company: string | null;
  notes: InterviewNotes;
  links: CallBriefingLinks;
  briefingText: string;
  googleCalendarUrl: string;
  ics: string;
  input: CallBriefingInput;
}

/**
 * Loads one round + gig + saved profile/content/answers and builds the complete
 * call opener, cheatsheet, calendar prep links, and plain-text briefing block.
 */
export function loadRoundCallBriefing(
  roundId: number,
  opts: DbOption & { baseUrl?: string | null } = {},
): LoadedCallBriefing {
  const round = getInterviewRound(roundId, opts);
  if (!round) throw new Error(`No interview round with id ${roundId}`);
  const gig = getGig(round.gigKey, opts);
  if (!gig) throw new Error(`No gig found with key "${round.gigKey}"`);

  const parsedConfig = ConfigSchema.safeParse(readRawConfig());
  const saved = parsedConfig.success ? parsedConfig.data : undefined;
  const notes = interviewNotes({
    ...learningSummary(round, opts),
    gig,
    type: round.type,
    prep: round.prep ?? getInterviewPrep(round.gigKey, opts)?.content ?? null,
    content: listContent(opts),
    answers: listConfirmedDraftAnswers(opts.db),
    profile: saved?.profile,
    terms: saved?.applicationTerms,
    privateRates: saved?.groups.flatMap((group) => group.needs.engagementProfiles.map(({ minRate }) => minRate)),
    people: round.people,
  });

  const input: CallBriefingInput = {
    gigKey: round.gigKey,
    roundId: round.id,
    title: gig.title,
    company: gig.company ?? null,
    type: round.type,
    startsAt: round.startsAt,
    endsAt: round.endsAt,
    timeZone: round.timeZone,
    meetingLink: round.link,
    gigUrl: gig.url,
    people: round.people,
    notes,
    baseUrl: dashboardBaseUrl(opts.baseUrl ?? process.env.GIGRADAR_PUBLIC_URL) ?? null,
  };

  return {
    gigKey: round.gigKey,
    roundId: round.id,
    title: gig.title,
    company: gig.company ?? null,
    notes,
    links: buildCallBriefingLinks(input),
    briefingText: formatCallBriefing(input),
    googleCalendarUrl: buildGoogleCalendarPrepUrl(input),
    ics: buildPrivatePrepIcs(input),
    input,
  };
}

/**
 * Finds the configured Gmail mailbox source (or the named sourceId) and emails
 * the round's call openers + cheatsheet + notes links strictly to self.
 */
export async function emailRoundCallBriefing(
  roundId: number,
  opts: DbOption & { baseUrl?: string | null; sourceId?: string; signal?: AbortSignal } = {},
): Promise<{ deliveredTo: string; messageId: string; notesUrl: string }> {
  const loaded = loadRoundCallBriefing(roundId, opts);
  const parsedConfig = ConfigSchema.safeParse(readRawConfig());
  if (!parsedConfig.success) {
    throw new Error("gigradar config: check /config Mail settings before emailing a cheatsheet.");
  }
  const gmailSources = parsedConfig.data.sources.filter(
    (s) => s.kind === "gmail-digest" && isMailboxSource(s),
  );
  const source = opts.sourceId
    ? gmailSources.find((s) => s.id === opts.sourceId)
    : gmailSources[0];
  if (!source) {
    throw new Error("No connected Gmail mailbox found in /config. Connect Gmail with sending enabled first, or use Copy / Add to Calendar.");
  }
  const sent = await sendSelfCallBriefingEmail({
    source,
    briefing: loaded.input,
    asciiOnlyDomains: parsedConfig.data.outbound?.asciiOnlyDomains,
    signal: opts.signal,
  });
  return { ...sent, notesUrl: loaded.links.notesUrl };
}
