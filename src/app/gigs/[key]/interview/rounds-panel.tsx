"use client";

import { InterviewScorecard } from "@/app/profile/interview-scorecard";
import { PracticeLesson } from "@/app/profile/practice-lesson";

// The rounds of one application (#298): add or change a round, read one in
// from a calendar invite, write up how it went and what was asked, and
// generate the prep packet for that round. Times are entered and shown in
// the round's own zone.
import Link from "next/link";
import { interviewNotesHref, roundActionLink } from "@/lib/apply/interview-notes-links";
import { useEffect, useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions/result";
import { ROUND_OUTCOMES, ROUND_TYPE_LABELS, ROUND_TYPES } from "@/lib/store/round-types";
import type { RoundPrepContent } from "@/lib/apply/round-prep";
import { formatInZone, isValidTimeZone, utcToZonedTime } from "@/lib/apply/zoned-time";
import type { RoundOutcome, RoundType, StoredInterviewRound } from "@/lib/store/interview-rounds";
import { deleteRoundAction, generateRoundPrepAction, ingestInviteAction, recordDebriefAction, saveRoundAction } from "./round-actions";
import { formatPeople, parsePeople } from "./round-form";

const OUTCOME_LABELS: Record<RoundOutcome, string> = {
  "advanced": "Moved forward",
  "rejected": "Rejected",
  "cancelled": "Cancelled",
  "no-show": "They did not show",
};

const BUTTON = "rounded-md border border-theme-surface-border bg-theme-surface px-3 py-1.5 text-sm font-medium text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";
const INPUT = "mt-1 w-full rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1.5 text-sm text-theme-text";
const LABEL = "block text-xs font-medium text-theme-text-dim";

function typeLabel(type: RoundType): string {
  const label = ROUND_TYPE_LABELS[type];
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function isPrep(prep: unknown): prep is RoundPrepContent {
  return typeof prep === "object" && prep !== null && typeof (prep as RoundPrepContent).focus === "string";
}

function List({ title, items }: { title: string; items: string[] | undefined }) {
  if (!items || items.length === 0) return null;
  return (
    <div>
      <h4 className="text-sm font-semibold text-theme-text">{title}</h4>
      <ul className="mt-1 ml-4 list-disc text-sm text-theme-text">
        {items.map((item, i) => <li key={i}>{item}</li>)}
      </ul>
    </div>
  );
}

function RoundForm({ round, defaultZone, busy, onSave, onCancel }: {
  round: StoredInterviewRound | undefined;
  defaultZone: string;
  busy: boolean;
  onSave: (form: Parameters<typeof saveRoundAction>[2]) => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState<RoundType>(round?.type ?? "recruiter");
  const [zone, setZone] = useState(round?.timeZone ?? defaultZone);
  const [startsAt, setStartsAt] = useState(round?.startsAt && round.timeZone ? utcToZonedTime(round.startsAt, round.timeZone) : "");
  const [people, setPeople] = useState(formatPeople(round?.people ?? []));
  const [link, setLink] = useState(round?.link ?? "");
  // With no zone on the round or the profile, start from the browser's.
  useEffect(() => {
    if (!zone) setZone(Intl.DateTimeFormat().resolvedOptions().timeZone ?? "");
  }, [zone]);
  const zoneOk = !startsAt || isValidTimeZone(zone);

  return (
    <form
      className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({ type, startsAt: startsAt || null, timeZone: zone.trim() || null, people: parsePeople(people), link: link.trim() || null });
      }}
    >
      <label className={LABEL}>
        Type
        <select className={INPUT} value={type} onChange={(e) => setType(e.target.value as RoundType)}>
          {ROUND_TYPES.map((t) => <option key={t} value={t}>{t === "other" ? "Other" : typeLabel(t)}</option>)}
        </select>
      </label>
      <label className={LABEL}>
        Meeting link
        <input className={INPUT} type="url" value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://" />
      </label>
      <label className={LABEL}>
        When (leave empty if not set yet)
        <input className={INPUT} type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
      </label>
      <label className={LABEL}>
        Time zone the time is in
        <input className={INPUT} value={zone} onChange={(e) => setZone(e.target.value)} placeholder="America/Chicago" aria-invalid={!zoneOk} />
        {!zoneOk && <span className="text-theme-tier-red">Use a zone name such as America/Chicago.</span>}
      </label>
      <label className={`${LABEL} sm:col-span-2`}>
        With whom (one per line: Name &lt;email&gt;, title)
        <textarea className={INPUT} rows={3} value={people} onChange={(e) => setPeople(e.target.value)} />
      </label>
      <div className="flex gap-2 sm:col-span-2">
        <button type="submit" className={BUTTON} disabled={busy || !zoneOk}>{round ? "Save round" : "Add round"}</button>
        <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function DebriefForm({ round, busy, onSave, onCancel }: {
  round: StoredInterviewRound;
  busy: boolean;
  onSave: (debrief: Parameters<typeof recordDebriefAction>[1]) => void;
  onCancel: () => void;
}) {
  const [notes, setNotes] = useState(round.notes ?? "");
  const [outcome, setOutcome] = useState<RoundOutcome | "">(round.outcome ?? "");
  const [questions, setQuestions] = useState(() => [...round.questions.map((q) => ({ question: q.question, answer: q.answer ?? "" })), { question: "", answer: "" }]);
  const setRow = (i: number, patch: Partial<{ question: string; answer: string }>) =>
    setQuestions((rows) => rows.map((row, at) => (at === i ? { ...row, ...patch } : row)));

  return (
    <form
      className="mt-3 flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSave({
          notes: notes.trim() || null,
          outcome: outcome || null,
          questions: questions.filter((q) => q.question.trim()).map((q) => ({ question: q.question.trim(), answer: q.answer.trim() || null })),
        });
      }}
    >
      <label className={LABEL}>
        How it went
        <textarea className={INPUT} rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      <label className={LABEL}>
        Outcome
        <select className={INPUT} value={outcome} onChange={(e) => setOutcome(e.target.value as RoundOutcome | "")}>
          <option value="">Not known yet</option>
          {ROUND_OUTCOMES.map((o) => <option key={o} value={o}>{OUTCOME_LABELS[o]}</option>)}
        </select>
      </label>
      <fieldset>
        <legend className={LABEL}>What was asked. A question saved with your answer goes to answer memory; without one it stays on this round.</legend>
        {questions.map((row, i) => (
          <div key={i} className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input className={INPUT} aria-label={`Question ${i + 1}`} placeholder="Question" value={row.question} onChange={(e) => setRow(i, { question: e.target.value })} />
            <textarea className={INPUT} aria-label={`Your answer to question ${i + 1}`} placeholder="What you answered" rows={1} value={row.answer} onChange={(e) => setRow(i, { answer: e.target.value })} />
          </div>
        ))}
        <button type="button" className={`${BUTTON} mt-2`} onClick={() => setQuestions((rows) => [...rows, { question: "", answer: "" }])}>Add a question</button>
      </fieldset>
      <div className="flex gap-2">
        <button type="submit" className={BUTTON} disabled={busy}>Save write-up</button>
        <button type="button" className={BUTTON} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function RoundPrep({ prep }: { prep: RoundPrepContent }) {
  return (
    <div className="mt-3 flex flex-col gap-3 border-t border-theme-surface-border pt-3">
      <p className="text-sm text-theme-text">{prep.focus}</p>
      {prep.verifiedGaps?.map(gap => <span key={gap} className="w-fit rounded border px-2 py-1 text-sm">{gap}</span>)}
      <List title="Top 3 Fixes Before Next Interview" items={prep.topFixes} />
      {!!prep.practiceTopics?.length && (
        <div className="flex flex-col gap-2 text-sm text-theme-text">
          {prep.practiceTopics.map(topic => <PracticeLesson key={topic} topic={topic} named />)}
        </div>
      )}
      {prep.carriedForward.length > 0 && (
        <div>
          <h4 className="text-sm font-semibold text-theme-text">From earlier rounds</h4>
          <ul className="mt-1 flex flex-col gap-2 text-sm text-theme-text">
            {prep.carriedForward.map((r) => (
              <li key={r.roundId}>
                <span className="font-medium">{typeLabel(r.type)}</span>
                {r.startsAt && r.timeZone && <> · {formatInZone(r.startsAt, r.timeZone)}</>}
                {r.outcome && <> · {OUTCOME_LABELS[r.outcome]}</>}
                {r.notes && <p className="whitespace-pre-wrap">{r.notes}</p>}
                {r.questions.length > 0 && (
                  <ul className="ml-4 list-disc">
                    {r.questions.map((q, i) => <li key={i}>{q.question}{q.answer ? ` — ${q.answer}` : ""}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      <List title="To pick up from earlier rounds" items={prep.followUps} />
      <List title="Likely questions" items={prep.likelyQuestions} />
      <List title="Points to make" items={prep.talkingPoints} />
      <List title="Questions to ask" items={prep.questionsToAsk} />
    </div>
  );
}

export function RoundsPanel({ gigKey, rounds: initialRounds, evaluations = [], defaultZone }: {
  gigKey: string;
  rounds: StoredInterviewRound[];
  evaluations?: import("@/lib/store/interview-evaluations").Evaluation[];
  /** The profile's time zone when it is a real zone name, else "". */
  defaultZone: string;
}) {
  const [rounds, setRounds] = useState(initialRounds);
  const [open, setOpen] = useState<{ form: "round" | "debrief"; roundId: number | null } | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [busy, startTransition] = useTransition();

  function run(action: () => Promise<ActionResult<StoredInterviewRound[]>>) {
    setError(undefined);
    startTransition(async () => {
      const result = await action();
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setRounds(result.data);
      setOpen(undefined);
    });
  }

  return (
    <section className="mt-6 rounded-lg border border-theme-surface-border bg-theme-surface p-4" aria-labelledby="rounds-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="rounds-heading" className="font-theme-heading text-lg font-semibold text-theme-text">Interview rounds</h2>
        <div className="flex flex-wrap items-center gap-2">
          <label className={`${BUTTON} cursor-pointer`}>
            Add from a calendar invite (.ics)
            <input
              type="file"
              accept=".ics,text/calendar"
              className="sr-only"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) run(async () => ingestInviteAction(gigKey, await file.text()));
              }}
            />
          </label>
          <button type="button" className={BUTTON} disabled={busy} onClick={() => setOpen({ form: "round", roundId: null })}>Add a round</button>
        </div>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-theme-tier-red">{error}</p>}
      {open?.form === "round" && open.roundId === null && (
        <RoundForm round={undefined} defaultZone={defaultZone} busy={busy} onCancel={() => setOpen(undefined)} onSave={(form) => run(() => saveRoundAction(gigKey, null, form))} />
      )}
      {rounds.length === 0 && <p className="mt-3 text-sm text-theme-text-dim">No rounds on file for this application yet.</p>}
      <ol className="mt-3 flex flex-col gap-3">
        {rounds.map((round, i) => {
          const link = roundActionLink(round.link);
          return (
            <li key={round.id} id={`round-${round.id}`} className="rounded-md border border-theme-surface-border p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-theme-text">
                    Round {i + 1}: {typeLabel(round.type)}
                    {round.outcome && <span className="ml-2 font-normal text-theme-text-dim">{OUTCOME_LABELS[round.outcome]}</span>}
                  </h3>
                  <p className="text-sm text-theme-text">
                    {round.startsAt && round.timeZone
                      ? <time dateTime={round.startsAt}>{formatInZone(round.startsAt, round.timeZone)} ({round.timeZone})</time>
                      : "No time set yet"}
                  </p>
                  {round.people.length > 0 && <p className="whitespace-pre-wrap text-sm text-theme-text-dim">With {formatPeople(round.people).split("\n").join("; ")}</p>}
                  {link && <a className="text-sm text-theme-text underline" href={link} target="_blank" rel="noreferrer">Open scheduled step</a>}
                  <div className="flex flex-wrap gap-3 text-sm">
                    <Link className="underline" href={interviewNotesHref(gigKey, round.id)}>Open notes sheet</Link>
                    {!isPrep(round.prep) && <span>Prep missing</span>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => setOpen({ form: "round", roundId: round.id })}>Edit</button>
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => setOpen({ form: "debrief", roundId: round.id })}>{round.debriefedAt ? "Edit write-up" : "Record how it went"}</button>
                  <button type="button" className={BUTTON} disabled={busy} onClick={() => run(() => generateRoundPrepAction(round.id))}>
                    {busy ? "Working…" : isPrep(round.prep) ? "Regenerate prep" : "Generate prep for this round"}
                  </button>
                  <button
                    type="button"
                    className={BUTTON}
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm("Delete this round, its write-up and its prep packet?")) run(() => deleteRoundAction(round.id));
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
              {open?.roundId === round.id && open.form === "round" && (
                <RoundForm round={round} defaultZone={defaultZone} busy={busy} onCancel={() => setOpen(undefined)} onSave={(form) => run(() => saveRoundAction(gigKey, round.id, form))} />
              )}
              {open?.roundId === round.id && open.form === "debrief" && (
                <DebriefForm round={round} busy={busy} onCancel={() => setOpen(undefined)} onSave={(debrief) => run(() => recordDebriefAction(round.id, debrief))} />
              )}
              {evaluations.filter(e => e.roundId === round.id).map(e =>
                <InterviewScorecard key={e.id} evaluation={e} episodeId={e.episodeId} />)}
              {round.notes && <p className="mt-2 whitespace-pre-wrap text-sm text-theme-text">{round.notes}</p>}
              {round.questions.length > 0 && (
                <div className="mt-2">
                  <h4 className="text-sm font-semibold text-theme-text">What was asked</h4>
                  <dl className="mt-1 text-sm text-theme-text">
                    {round.questions.map((q) => (
                      <div key={q.id} className="mt-1">
                        <dt className="font-medium">{q.question}</dt>
                        <dd className="whitespace-pre-wrap text-theme-text-dim">{q.answer ?? "No answer recorded"}{q.answerTopic && ` (in answer memory as ${q.answerTopic})`}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              {isPrep(round.prep) && <RoundPrep prep={round.prep} />}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
