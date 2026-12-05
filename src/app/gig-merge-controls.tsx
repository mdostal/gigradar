"use client";

import { useState, useTransition } from "react";
import { mergeGigsAction, undoGigMergeAction } from "./actions";

export function GigMergeControls({ candidateKeys }: { candidateKeys: string[] }) {
  const [keepKey, setKeepKey] = useState(candidateKeys[0]!);
  const [duplicateKey, setDuplicateKey] = useState(candidateKeys[1]!);
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();

  return (
    <form className="flex flex-wrap items-center gap-2 py-1" onSubmit={(event) => {
      event.preventDefault();
      startTransition(async () => {
        const result = await mergeGigsAction(keepKey, duplicateKey);
        setMessage(result.ok ? "Gigs merged." : result.error);
      });
    }}>
      <label>Keep <select className="rounded border" value={keepKey} onChange={(event) => setKeepKey(event.target.value)}>
        {candidateKeys.map((key) => <option key={key}>{key}</option>)}
      </select></label>
      <label>Merge <select className="rounded border" value={duplicateKey} onChange={(event) => setDuplicateKey(event.target.value)}>
        {candidateKeys.map((key) => <option key={key}>{key}</option>)}
      </select></label>
      <button type="submit" disabled={pending || keepKey === duplicateKey} className="rounded border px-2 disabled:opacity-50">Merge gigs</button>
      {message && <span role="status">{message}</span>}
    </form>
  );
}

export function UndoGigMergeButton({ id }: { id: number }) {
  const [message, setMessage] = useState("");
  const [pending, startTransition] = useTransition();
  return (
    <>
      <button type="button" disabled={pending} className="ml-2 rounded border px-2 disabled:opacity-50" onClick={() => {
        startTransition(async () => {
          const result = await undoGigMergeAction(id);
          setMessage(result.ok ? "Merge undone." : result.error);
        });
      }}>Undo merge</button>
      {message && <span role="status" className="ml-2">{message}</span>}
    </>
  );
}
