"use client";

import { useState, useTransition } from "react";
import { setDraftStatusAction, updateDraftContentAction } from "./actions";

interface ReviewItem {
  title: string;
  warnings?: string[];
  gigKey: string;
  coverText: string;
  answers: Record<string, string>;
}

export function DraftReview({ drafts }: { drafts: ReviewItem[] }) {
  const [result, setResult] = useState("");
  return (
    <main className="mx-auto max-w-3xl space-y-4 p-4">
      <h1 className="text-2xl font-bold">Drafts</h1>
      <p>Save edits before approving. Approval may send immediately under your submit policy.</p>
      <p role="status">{result}</p>
      {!drafts.length && <p>No drafts awaiting review.</p>}
      {drafts.map(draft => (
        <section key={draft.gigKey} className="space-y-3 break-words rounded-lg border border-theme-surface-border p-4">
          <h2 className="text-lg font-semibold">{draft.title}</h2>
          {draft.warnings?.map(warning => <p key={warning}>{warning}</p>)}
          <DraftEditor {...draft} onReview={setResult} />
        </section>
      ))}
    </main>
  );
}

type Wording = Pick<ReviewItem, "coverText" | "answers">;

export function isDirty(saved: Wording, current: Wording): boolean {
  return current.coverText !== saved.coverText
    || Object.keys(saved.answers).some(key => current.answers[key] !== saved.answers[key]);
}

function DraftEditor({ gigKey, title, coverText, answers, onReview }: ReviewItem & { onReview: (result: string) => void }) {
  // The last stored wording. A save adopts what the store kept, which the
  // outbound check may have normalized, so Approve unlocks without a reload.
  const [saved, setSaved] = useState({ coverText, answers });
  const [cover, setCover] = useState(coverText);
  const [responses, setResponses] = useState(answers);
  const [message, setMessage] = useState("");
  const [pending, start] = useTransition();
  const dirty = isDirty(saved, { coverText: cover, answers: responses });
  const field = "block w-full rounded border border-theme-surface-border p-2 text-sm";
  const button = "rounded border border-theme-surface-border-strong px-3 py-2 disabled:opacity-50";

  return (
    <fieldset disabled={pending} className="min-w-0 space-y-3" onChange={() => setMessage("")}>
      <label className="block">Cover letter
        <textarea className={field} rows={6} value={cover} onChange={e => setCover(e.target.value)} />
      </label>
      {Object.entries(responses).map(([question, answer]) => (
        <label key={question} className="block">{question}
          <textarea className={field} rows={3} value={answer}
            onChange={e => setResponses({ ...responses, [question]: e.target.value })} />
        </label>
      ))}
      <div className="flex flex-wrap gap-2">
        <button className={button} disabled={!dirty} onClick={() => start(async () => {
          const result = await updateDraftContentAction(gigKey, { coverText: cover, answers: responses });
          if (!result.ok) return setMessage(result.error);
          const stored = result.data.saved;
          setSaved(stored);
          setCover(stored.coverText);
          setResponses(stored.answers);
          setMessage(isDirty(stored, { coverText: cover, answers: responses }) ? "Saved. Review the normalized text before approving." : "Saved");
        })}>Save edits</button>
        <button className={button} disabled={dirty} onClick={() => start(async () => {
          const result = await setDraftStatusAction(gigKey, "approved");
          if (!result.ok) return setMessage(result.error);
          const { submit } = result.data;
          const detail = submit?.status === "failed" ? submit.error
            : submit?.status === "not-submitted" ? submit.reasons.join(" ") : "";
          onReview(`${title} — ${result.data.status}. ${detail}`);
        })}>Approve</button>
      </div>
      <p role="status">{message}</p>
    </fieldset>
  );
}
