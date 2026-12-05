"use client";

import { useEffect, useState } from "react";

const coding = {
  title: "Timed coding practice",
  prompt: "Write a function that returns the first event ID that appears twice, in order of its second occurrence. Return null if no ID repeats.",
  review: "Check empty input, unique IDs, consecutive repeats and competing repeats. One solution scans left to right, keeps a set of seen IDs and returns as soon as it finds a repeat.",
};
const recorded = {
  title: "Recorded interview practice",
  prompt: "Rehearse aloud: tell me about a project where you had to make a difficult trade-off. Summarize the situation, your decision and the result. Use the box for a few speaking notes.",
  review: "Check whether you made the trade-off explicit, described your own decision and gave a concrete result.",
};
const takeHome = {
  title: "Take-home assignment practice",
  prompt: "Sketch a design for importing a CSV of customer records. Handle duplicate rows and invalid data. Outline your assumptions, approach and test cases.",
  review: "Check how the import can be retried, how errors are reported and which tests would prove the import works.",
};

export function AssessmentPractice({ format, provider }: {
  format?: string | null;
  provider?: { name: string; reference: string; practice: string };
}) {
  const exercise = format === "One-way recorded interview" || format === "AI interview" ? recorded
    : format === "Take-home assignment" ? takeHome : coding;
  const [deadline, setDeadline] = useState<number | null>(null);
  const [remaining, setRemaining] = useState(0);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (deadline === null) return;
    const update = () => setRemaining(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, [deadline]);

  function start() {
    setSubmitted(false);
    setRemaining(600);
    setDeadline(Date.now() + 600_000);
  }

  const finished = submitted || (deadline !== null && remaining === 0);

  return (
    <section className="rounded border p-3" aria-labelledby="practice-heading">
      <h2 id="practice-heading">{exercise.title}</h2>
      <p>Invite format · {format ?? "[Blank]"}</p>
      <p>Rehearse with an original exercise. The practice timer is independent of the invitation.</p>
      {provider && <p><a className="underline" href={provider.reference}>{provider.name} candidate guide</a>
        {" · "}<a className="underline" href={provider.practice}>Public practice resources</a></p>}
      {deadline === null ? <button type="button" className="mt-2 rounded border px-3 py-1" onClick={start}>Start 10-minute practice</button> : (
        <div className="mt-3 space-y-2">
          <p aria-live="polite">{finished ? submitted ? "Practice submitted" : "Time is up" : "Practice in progress"}</p>
          {!finished && <p aria-label="Time remaining">{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</p>}
          <p>{exercise.prompt}</p>
          {exercise === coding && <p><code>["a", "b", "b", "a"] → "b"</code></p>}
          <label className="block">Your solution
            <textarea className="mt-1 block w-full rounded border bg-transparent p-2 font-mono" rows={7} readOnly={finished} />
          </label>
          {finished
            ? <p>{exercise.review}</p>
            : <button type="button" className="rounded border px-3 py-1" onClick={() => setSubmitted(true)}>Submit practice</button>}
        </div>
      )}
    </section>
  );
}
