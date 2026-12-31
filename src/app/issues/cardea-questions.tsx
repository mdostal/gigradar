"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { CardeaQuestion } from "@/lib/store/cardea-events";
import { answerCardeaQuestionAction } from "./cardea-actions";

/** Events from Cardea that could be about more than one job. Each is asked once. */
export function CardeaQuestions({ questions }: { questions: CardeaQuestion[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (questions.length === 0) return null;
  const answer = (id: number, ref: string) => start(async () => {
    const result = await answerCardeaQuestionAction(id, ref);
    setError(result.ok ? null : result.error);
    if (result.ok) router.refresh();
  });
  return (
    <section aria-labelledby="cardea-questions" className="space-y-3">
      <h2 id="cardea-questions" className="font-theme-heading text-lg">Which job is this about?</h2>
      {error && <p role="alert" className="text-theme-err-fg">{error}</p>}
      {questions.map((question) => (
        <fieldset key={question.id} disabled={pending} className="space-y-2 rounded border p-3">
          <legend className="px-1">{question.subject}</legend>
          <ul className="space-y-2">
            {question.candidates.map((candidate) => (
              <li key={candidate.ref}>
                <button type="button" className="underline" onClick={() => answer(question.id, candidate.ref)}>{candidate.label}</button>
                <span className="text-sm text-theme-text-dim"> {candidate.reason}</span>
              </li>
            ))}
            <li><button type="button" className="underline" onClick={() => answer(question.id, "none")}>None of these</button></li>
          </ul>
        </fieldset>
      ))}
    </section>
  );
}
