import { InterviewScorecard } from "@/app/profile/interview-scorecard";
import { roundEvaluations } from "@/lib/store/interview-evaluations";
import { learningSummary } from "@/lib/apply/round-prep";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  buildGoogleCalendarPrepUrl,
  buildPrivatePrepIcs,
  formatCallBriefing,
  type CallBriefingInput,
} from "@/lib/apply/call-briefing";
import { interviewNotes } from "@/lib/apply/interview-notes";
import { mailRoundEvidence, roundActionLink } from "@/lib/apply/interview-notes-links";
import { extractAssessment } from "@/lib/assessments/briefing";
import { assessmentProviders } from "@/lib/assessments/providers";
import { formatInZone } from "@/lib/apply/zoned-time";
import { readRawConfig } from "@/lib/config/save";
import { ConfigSchema } from "@/lib/config/schema";
import { listConfirmedDraftAnswers } from "@/lib/content/answer-sources";
import { getGig, getInterviewPrep, getInterviewRound } from "@/lib/store";
import { listAssessmentRequests } from "@/lib/store/assessments";
import { listContent } from "@/lib/store/content";
import { ROUND_TYPE_LABELS } from "@/lib/store/round-types";
import { BriefingActions } from "./briefing-actions";
import { AssessmentPractice } from "./practice";
import { PrintButton } from "./print-button";
import styles from "./notes.module.css";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

async function requestOrigin(): Promise<string | null> {
  if (process.env.GIGRADAR_PUBLIC_URL) return process.env.GIGRADAR_PUBLIC_URL;
  try {
    const hdrs = await headers();
    const host = hdrs.get("x-forwarded-host") ?? hdrs.get("host");
    if (!host) return null;
    const proto = hdrs.get("x-forwarded-proto") ?? "http";
    return `${proto}://${host}`;
  } catch {
    return null;
  }
}

export default async function InterviewNotesPage({ params }: { params: Promise<{ key: string; roundId: string }> }) {
  const { key, roundId } = await params;
  const gigKey = decodeURIComponent(key);
  const id = Number(roundId);
  if (!Number.isSafeInteger(id) || id < 1) notFound();
  const round = getInterviewRound(id);
  const gig = getGig(gigKey);
  if (!round || round.gigKey !== gigKey || !gig) notFound();

  const config = ConfigSchema.safeParse(readRawConfig());
  const saved = config.success ? config.data : undefined;
  const notes = interviewNotes({
    ...learningSummary(round),
    gig, type: round.type, prep: round.prep ?? getInterviewPrep(gigKey)?.content,
    content: listContent(), answers: listConfirmedDraftAnswers(),
    profile: saved?.profile, terms: saved?.applicationTerms,
    privateRates: saved?.groups.flatMap((group) => group.needs.engagementProfiles.map(({ minRate }) => minRate)),
    people: round.people,
  });
  const baseUrl = await requestOrigin();
  const briefingInput: CallBriefingInput = {
    gigKey,
    roundId: id,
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
    baseUrl,
  };
  const briefingText = formatCallBriefing(briefingInput);
  const googleCalendarUrl = buildGoogleCalendarPrepUrl(briefingInput);
  const ics = buildPrivatePrepIcs(briefingInput);
  const slug = `${gig.company ?? "call"}-${gig.title}`.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 48);
  const icsFilename = `gigradar-prep-${slug || id}.ics`;

  const href = `/gigs/${encodeURIComponent(gigKey)}/interview#round-${id}`;
  const link = roundActionLink(round.link);
  const assessment = round.type === "assessment" && round.evidence
    ? listAssessmentRequests({}).find((request) => request.gigKey === gigKey && request.source === "mail"
      && mailRoundEvidence(request.evidence) === round.evidence)?.briefing
    : undefined;
  const format = assessment?.format ?? (round.type === "assessment" ? extractAssessment(round.notes ?? "")?.format : undefined);
  const host = link && URL.canParse(link) ? new URL(link).hostname : "";
  const provider = assessmentProviders.find(({ name, domain }) =>
    name === assessment?.platform || host === domain || host.endsWith(`.${domain}`));
  const blank = <span className={styles.blank}>[Blank]</span>;

  return (
    <>
      <RenderedProfileMarker />
      <main className={styles.sheet}>
        <div className={`${styles.screenOnly} mb-4 flex flex-wrap items-center gap-3 text-sm`}>
          <Link href={href} className="underline">Back to round</Link>
          {link && <a href={link} target="_blank" rel="noreferrer" className="underline">Open scheduled step</a>}
          <PrintButton />
          <BriefingActions
            roundId={id}
            briefingText={briefingText}
            googleCalendarUrl={googleCalendarUrl}
            ics={ics}
            icsFilename={icsFilename}
          />
        </div>
        <header className="mb-4">
          <h1>{gig.title} · Call cheatsheet &amp; notes</h1>
          <p>{gig.company} · {ROUND_TYPE_LABELS[round.type]}{round.startsAt && round.timeZone
            ? ` · ${formatInZone(round.startsAt, round.timeZone)} (${round.timeZone})` : ""}</p>
          {!round.prep && <p className={styles.screenOnly}>Round prep missing. <Link href={href} className="underline">Generate round prep</Link></p>}
        </header>
        {notes.verifiedGaps?.map(gap => <p key={gap} className="mb-2 font-medium">{gap}</p>)}
        {notes.topFixes && <section className="mb-4">
          <h2>Top 3 Fixes Before Next Interview</h2>
          <ol className="ml-4 list-decimal">{notes.topFixes.map(fix => <li key={fix}>{fix}</li>)}</ol>
        </section>}
        <div className={styles.grid}>
          <section>
            <h2>Call openers</h2>
            <dl>
              <div className="mb-1"><dt className="font-semibold">Opening line</dt><dd>{notes.openers.openingLine}</dd></div>
              <div className="mb-1"><dt className="font-semibold">30-second bridge</dt><dd>{notes.openers.thirtySecondBridge}</dd></div>
              <div className="mb-1"><dt className="font-semibold">Wrap-up / close</dt><dd>{notes.openers.closer}</dd></div>
            </dl>
          </section>
          <section>
            <h2>Stories to tell</h2>
            <ol className="ml-4 list-decimal">
              {Array.from({ length: 3 }, (_, i) => <li key={i}>{notes.stories[i]?.split(/(\d[\d.,]*%?)/u).map((part, index) =>
                index % 2 ? <mark key={index}>{part}</mark> : part) ?? blank}</li>)}
            </ol>
          </section>
          <section>
            <h2>Likely questions</h2>
            <dl>{notes.questions.map(({ question, answer }) => <div key={question} className="mb-1">
              <dt className="font-semibold">{question}</dt><dd>{answer ?? blank}</dd>
            </div>)}</dl>
          </section>
          <section>
            <h2>Questions to ask</h2>
            <ul className="ml-4 list-disc">{notes.questionsToAsk.map((question, i) => <li key={i}>{question}</li>)}</ul>
          </section>
          <section>
            <h2>Pay position</h2>
            <p>Posted range · {notes.postedPay ?? blank}</p>
            <p>Target to quote · {notes.quote ?? blank}</p>
            <p><mark>{notes.payLine}</mark></p>
          </section>
          <section>
            <h2>People on the call</h2>
            {round.people.length ? <ul>{round.people.map((person, i) =>
              <li key={i}>{person.name ?? blank} · {person.title ?? blank}</li>)}</ul> : blank}
          </section>
          <section>
            <h2>Stage tip</h2>
            <p>{notes.tip}</p>
          </section>
        </div>
        {roundEvaluations(id).map(e => (
          <div key={e.id} className={styles.screenOnly}>
            <InterviewScorecard evaluation={e} episodeId={e.episodeId} />
          </div>
        ))}
        {round.type === "assessment" && <div className={`${styles.screenOnly} mt-6`}><AssessmentPractice format={format} provider={provider} /></div>}
      </main>
    </>
  );
}
