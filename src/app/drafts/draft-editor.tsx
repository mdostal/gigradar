"use client";

import { useState, useTransition } from "react";
import { setDraftStatusAction, updateDraftContentAction } from "./actions";

export function DraftEditor({ gigKey, coverText, answers }: {
  gigKey: string;
  coverText: string;
  answers: Record<string, string>;
}) {
  const [cover, setCover] = useState(coverText);
  const [responses, setResponses] = useState(answers);
  const [message, setMessage] = useState("");
  const [pending, start] = useTransition();
  const dirty = cover !== coverText || Object.keys(answers).some(key => responses[key] !== answers[key]);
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
          setMessage(result.ok ? "Saved" : result.error);
        })}>Save edits</button>
        <button className={button} disabled={dirty} onClick={() => start(async () => {
          const result = await setDraftStatusAction(gigKey, "approved");
          if (!result.ok) setMessage(result.error);
        })}>Approve</button>
      </div>
      <p role="status">{message}</p>
    </fieldset>
  );
}
