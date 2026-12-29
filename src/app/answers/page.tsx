// /answers: answer memory for the owner. Every saved answer to a recurring
// form question, the unconfirmed ones (an agent's candidate) first, each with
// a one-click Confirm and an edit that saves and confirms. Drafts and form
// fills only reuse confirmed answers, so this is where an agent's candidate
// becomes usable. `?topic=` (the link get_answer_confirmation hands the
// agent to show in a thread) puts that answer on top.
import { listAnswersForReview, normalizeTopic, type ApplicantAnswer } from "@/lib/apply/answer-memory";
import { confirmAnswerAction, editAnswerAction } from "./actions";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";

export const dynamic = "force-dynamic";

const BUTTON = "rounded border border-brand-border px-3 py-1 text-sm hover:bg-brand-surface";
const dateTime = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

function AnswerCard({ a, focused }: { a: ApplicantAnswer; focused: boolean }) {
  const confirmed = a.savedBy === "owner";
  return (
    <article
      id={`answer-${a.topic}`}
      className={`rounded-md border p-4 ${focused ? "border-theme-text" : "border-theme-surface-border"}`}
      aria-current={focused ? "true" : undefined}
    >
      <p className="text-sm text-theme-text-dim">
        <span className={confirmed ? "" : "font-semibold text-theme-text"}>{confirmed ? "Confirmed by you" : "Not confirmed"}</span>
        {" · "}{a.topic}{a.category ? ` · ${a.category}` : ""}
        {a.source ? ` · ${a.source}` : ""}{" · "}{dateTime.format(new Date(a.updatedAt))}
      </p>
      <h2 className="mt-1 break-words font-semibold">{a.question}</h2>
      <p className="mt-2 whitespace-pre-wrap break-words rounded border border-theme-surface-border p-2">{a.answer}</p>
      {!confirmed && (
        <form action={confirmAnswerAction} className="mt-3">
          <input type="hidden" name="topic" value={a.topic} />
          <input type="hidden" name="seen" value={a.answer} />
          <button type="submit" className={BUTTON}>Confirm this answer</button>
        </form>
      )}
      <details className="mt-3 text-sm">
        <summary className="cursor-pointer">Edit</summary>
        <form action={editAnswerAction} className="mt-2 space-y-2">
          <input type="hidden" name="topic" value={a.topic} />
          <input type="hidden" name="seen" value={a.answer} />
          <label className="block" htmlFor={`edit-${a.topic}`}>Your answer</label>
          <textarea id={`edit-${a.topic}`} name="answer" required rows={3} maxLength={5000} defaultValue={a.answer} className="w-full rounded border border-brand-border bg-transparent p-2" />
          <button type="submit" className={BUTTON}>Save and confirm</button>
        </form>
      </details>
    </article>
  );
}

export default async function AnswersPage({ searchParams }: { searchParams?: Promise<{ topic?: string }> }) {
  const wanted = (await searchParams)?.topic;
  const focus = wanted ? normalizeTopic(wanted) : null;
  const all = listAnswersForReview();
  const answers = focus ? [...all.filter((a) => a.topic === focus), ...all.filter((a) => a.topic !== focus)] : all;
  const unconfirmed = all.filter((a) => a.savedBy !== "owner").length;

  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
        <header>
          <h1 className="text-2xl font-bold tracking-tight">Saved answers</h1>
          <p className="mt-2 text-sm text-theme-text-dim">
            Answers to the questions application forms keep asking. Drafts and form fills reuse only the ones you confirmed;
            an agent can suggest an answer but cannot confirm it. {unconfirmed} waiting for you.
          </p>
        </header>
        {focus && !all.some((a) => a.topic === focus) && (
          <p role="status" className="text-sm">No saved answer for “{focus}”. It may have been removed.</p>
        )}
        <section className="space-y-3" aria-label="Saved answers">
          {answers.length === 0 && <p className="text-sm text-theme-text-dim">No saved answers yet.</p>}
          {answers.map((a) => <AnswerCard key={a.topic} a={a} focused={a.topic === focus} />)}
        </section>
      </main>
    </>
  );
}
