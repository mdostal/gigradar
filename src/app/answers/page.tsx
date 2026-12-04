import { listAnswerRequests, listAnswers, type ApplicantAnswer } from "@/lib/apply/answer-memory";
import { answerQuestionKey } from "@/lib/apply/answer-question";
import { removeSavedAnswer, saveAnswerEdit, saveRequestedAnswer } from "./actions";

export const dynamic = "force-dynamic";

const panel = "space-y-3 rounded-lg border border-current/20 p-4";
const input = "block w-full rounded border border-current/30 bg-transparent p-2";
const button = "rounded border border-current/30 px-3 py-1 font-medium";

function SavedAnswer({ entry }: { entry: ApplicantAnswer }) {
  return (
    <article className={panel}>
      <form action={saveAnswerEdit.bind(null, entry.id)} className="space-y-2">
        <label className="block font-medium" htmlFor={entry.id}>{entry.question}</label>
        <textarea id={entry.id} name="answer" className={input} required defaultValue={entry.answer} />
        <button className={button}>{entry.source === "owner" ? "Save changes" : "Confirm answer"}</button>
      </form>
      <p className="text-sm opacity-75">
        {entry.source === "owner" ? "Owner confirmed" : "Agent suggestion · unconfirmed"}
        {" · "}
        <time dateTime={entry.updatedAt}>{entry.updatedAt.slice(0, 10)}</time>
      </p>
      <form action={removeSavedAnswer.bind(null, entry.id)}>
        <button className={button} aria-label={`Delete answer for ${entry.question}`}>Delete</button>
      </form>
    </article>
  );
}

export default function AnswersPage() {
  const answers = listAnswers();
  const requests = listAnswerRequests();
  const waiting = requests.filter((request) => !request.ready);
  const ready = requests.filter((request) => request.ready);
  const questions = new Map(waiting.map((request) => [answerQuestionKey(request.question), request.question]));
  const proposals = answers.filter((entry) => entry.source === "agent");
  const confirmedAnswers = answers.filter((entry) => entry.source === "owner");

  return (
    <main className="mx-auto max-w-4xl space-y-8 px-4 py-6">
      <h1 className="text-2xl font-semibold">Answers</h1>
      <section className="space-y-3" aria-labelledby="needs-answer">
        <h2 id="needs-answer" className="text-lg font-semibold">Needs an answer</h2>
        {questions.size === 0 && <p>No questions waiting for an answer.</p>}
        {[...questions].map(([key, question]) => (
          <form key={key} action={saveRequestedAnswer.bind(null, question)} className={panel}>
            <label className="block font-medium" htmlFor={`request-${encodeURIComponent(key)}`}>{question}</label>
            <textarea id={`request-${encodeURIComponent(key)}`} name="answer" className={input} required />
            <button className={button}>Save answer</button>
          </form>
        ))}
        {ready.length > 0 && (
          <>
            <h3 className="font-medium">Ready to resume</h3>
            <ul className="list-disc space-y-1 pl-5">
              {ready.map(({ applicationKey, fieldKey, question }) => (
                <li key={JSON.stringify([applicationKey, fieldKey])}>{question} · {applicationKey}</li>
              ))}
            </ul>
          </>
        )}
      </section>
      <section className="space-y-3" aria-labelledby="unconfirmed-answers">
        <h2 id="unconfirmed-answers" className="text-lg font-semibold">Awaiting confirmation</h2>
        {proposals.length === 0 && <p>No agent suggestions awaiting confirmation.</p>}
        {proposals.map((entry) => <SavedAnswer key={entry.id} entry={entry} />)}
      </section>
      <section className="space-y-3" aria-labelledby="saved-answers">
        <h2 id="saved-answers" className="text-lg font-semibold">Saved answers</h2>
        {confirmedAnswers.length === 0 && <p>No confirmed answers yet.</p>}
        {confirmedAnswers.map((entry) => <SavedAnswer key={entry.id} entry={entry} />)}
      </section>
    </main>
  );
}
