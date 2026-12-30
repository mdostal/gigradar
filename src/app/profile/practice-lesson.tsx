"use client";

// "Practise this" on a gap or a round's prep topic (PANT-4336): starts a
// lesson Kuebiko runs and Cardea holds, and lets the owner talk in it by
// chat. The lines live only in this panel's state; gigradar keeps none of
// them. Hidden until `practice` is set, so an install without Kuebiko and
// Cardea looks as before.
import { useEffect, useState, useTransition } from "react";
import type { LessonStarted } from "@/lib/practice/lesson";
import { endLessonAction, practiceOfferedAction, sayInLessonAction, startLessonAction } from "./practice-actions";

const button = "rounded border border-theme-surface-border px-2 py-1 hover:border-theme-accent disabled:opacity-50";

// One question per page load, shared by every "Practise this" on the page.
let offered: Promise<boolean> | null = null;

type Line = { who: "you" | "lesson"; text: string };

/** `named` shows the topic beside the button, where nothing else on the page says it. */
export function PracticeLesson({ topic, named = false }: { topic: string; named?: boolean }) {
  const [show, setShow] = useState(false);
  const [pending, start] = useTransition();
  const [lesson, setLesson] = useState<LessonStarted | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [draft, setDraft] = useState("");
  const [ended, setEnded] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let live = true;
    (offered ??= practiceOfferedAction().catch(() => false)).then(yes => { if (live) setShow(yes); });
    return () => { live = false; };
  }, []);
  if (!show) return null;

  function begin() {
    setMessage("");
    start(async () => {
      const result = await startLessonAction(topic);
      if (!result.ok) return setMessage(result.error);
      setLesson(result.data);
      setEnded(false);
      setLines(result.data.openingLine ? [{ who: "lesson", text: result.data.openingLine }] : []);
    });
  }

  function say() {
    if (!lesson || !draft.trim()) return;
    const text = draft;
    setMessage("");
    start(async () => {
      const result = await sayInLessonAction(lesson.cardeaSessionId, text);
      if (!result.ok) return setMessage(result.error);
      setDraft("");
      setLines(prev => [...prev, { who: "you", text }, ...result.data.replies.map(reply => ({ who: "lesson" as const, text: reply }))]);
      if (result.data.ended) setEnded(true);
    });
  }

  function stop() {
    if (!lesson) return;
    setMessage("");
    start(async () => {
      const result = await endLessonAction(lesson.cardeaSessionId, lesson.kuebikoSessionId);
      if (!result.ok) return setMessage(result.error);
      setEnded(true);
    });
  }

  if (!lesson) {
    return <div className="space-y-1">
      {named && <span className="mr-2 font-medium">{topic}</span>}
      <button type="button" className={button} disabled={pending} onClick={begin}>
        {pending ? "Starting lesson…" : "Practise this"}
      </button>
      {message && <p role="alert" className="text-xs">Lesson not started: {message}</p>}
    </div>;
  }

  return (
    <section aria-label={`Lesson on ${topic}`} className="space-y-1 rounded border border-theme-surface-border p-2">
      <p className="text-xs text-theme-text-dim">
        {ended ? `Lesson on ${topic} ended. Approve what it showed in Kuebiko to close the gap.` : `Lesson on ${topic} started, held by Cardea.`}
      </p>
      <ol className="space-y-1">
        {lines.map((line, i) => <li key={i} className="whitespace-pre-wrap"><strong>{line.who === "you" ? "You" : "Lesson"}</strong> · {line.text}</li>)}
      </ol>
      {!ended && <form className="flex gap-2" onSubmit={event => { event.preventDefault(); say(); }}>
        <input aria-label="Your answer" className={button + " flex-1 bg-theme-surface"} value={draft} maxLength={320}
          onChange={event => setDraft(event.target.value)} disabled={pending} />
        <button type="submit" className={button} disabled={pending || !draft.trim()}>Say</button>
        <button type="button" className={button} disabled={pending} onClick={stop}>End lesson</button>
      </form>}
      {ended && <button type="button" className={button} disabled={pending} onClick={() => { setLesson(null); setLines([]); }}>Close</button>}
      {message && <p role="alert" className="text-xs">{message}</p>}
    </section>
  );
}
