"use client";

import { useEffect, useState } from "react";

export function AssessmentPractice() {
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
      <h2 id="practice-heading">Timed coding practice</h2>
      <p>Try an original coding-platform exercise. Use the language you plan to use in the assessment.</p>
      {deadline === null ? <button type="button" className="mt-2 rounded border px-3 py-1" onClick={start}>Start 10-minute practice</button> : (
        <div className="mt-3 space-y-2">
          <p aria-live="polite">{finished ? submitted ? "Practice submitted" : "Time is up" : "Practice in progress"}</p>
          {!finished && <p aria-label="Time remaining">{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</p>}
          <p>Write a function that returns the first event ID that appears twice, in order of its second occurrence. Return null if no ID repeats.</p>
          <p><code>["a", "b", "b", "a"] → "b"</code></p>
          <label className="block">Your solution
            <textarea className="mt-1 block w-full rounded border bg-transparent p-2 font-mono" rows={7} readOnly={finished} />
          </label>
          {finished
            ? <p>Check empty input, unique IDs, consecutive repeats and competing repeats. One solution scans left to right, keeps a set of seen IDs and returns as soon as it finds a repeat.</p>
            : <button type="button" className="rounded border px-3 py-1" onClick={() => setSubmitted(true)}>Submit practice</button>}
        </div>
      )}
    </section>
  );
}
