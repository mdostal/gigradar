"use client";

import { useState, useTransition } from "react";
import type { ActionResult } from "@/lib/actions/result";
import type { Evaluation } from "@/lib/store/interview-evaluations";
import { learningPreview } from "@/lib/episodes/learning-signals";
import { judgeAction, checklistAction, offloadAction } from "./judge-actions";
import { PracticeLesson } from "./practice-lesson";

const button = "rounded border border-theme-surface-border px-2 py-1 hover:border-theme-accent disabled:opacity-50";
export type RoundChoice = { id: number; label: string };

export function InterviewScorecard({ evaluation, episodeId, rounds = [] }: {
  evaluation: Evaluation | null;
  episodeId: number;
  rounds?: RoundChoice[];
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState("");
  const [round, setRound] = useState("");
  function run(action: () => Promise<ActionResult<null>>) {
    setError("");
    start(async () => {
      const result = await action();
      if (!result.ok) setError(result.error);
    });
  }
  const eligible = evaluation?.improvements.filter(i => i.destination === "suada" && i.handoffStatus === "new") ?? [];
  function offload(items: typeof eligible) {
    if (!evaluation || !items.length) return null;
    const turn = (item: typeof items[number]) => evaluation.turns.find(t => t.index === item.turnIndex)!;
    const payload = JSON.stringify(items.map(item => learningPreview(item, turn(item))));
    const preview = items.map(item => learningPreview(item, turn(item), "set when you offload"));
    return <div className="space-y-1">
      <details>
        <summary className="cursor-pointer">Preview stripped data · {preview.map(group => group[0]!.subject).join(", ")}</summary>
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words p-2 text-xs">{JSON.stringify(preview.flat(), null, 2)}</pre>
      </details>
      <button type="button" className={button} disabled={pending}
        onClick={() => run(() => offloadAction(items.map(i => i.id), payload))}>
        {items.length > 1 ? `Offload all ${items.length} gaps to Suada` : "Offload to Suada"}
      </button>
    </div>;
  }
  return (
    <section aria-label="Interview Judge" className="mt-2 w-full space-y-2 border-t border-theme-surface-border pt-2 text-sm text-theme-text">
      {!evaluation ? (
        <div className="flex flex-wrap items-center gap-2">
          {rounds.length ? <>
            <select aria-label="Interview round" className={button + " max-w-full bg-theme-surface"} value={round}
              onChange={event => setRound(event.target.value)} disabled={pending}>
              <option value="">Choose interview round</option>
              {rounds.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
            <button type="button" className={button} disabled={!round || pending}
              onClick={() => run(() => judgeAction(episodeId, Number(round)))}>
              {pending ? "Scoring…" : "Judge interview"}
            </button>
            <small>Uses your configured model with your answers and matching confirmed career entries.</small>
          </> : <a className="underline" href="/pipeline">Add an interview round in Pipeline to score this recording</a>}
        </div>
      ) : <>
        <h4 className="font-semibold">Interview score · {evaluation.overallScore}/10 · Round #{evaluation.roundId}</h4>
        {evaluation.turns.map(t => (
          <details key={t.index}>
            <summary className="cursor-pointer">Answer {t.index + 1} · {t.topic}</summary>
            <div className="space-y-1 border-l pl-3">
              <p className="text-xs text-theme-text-dim">Accuracy {t.accuracy} · Delivery {t.delivery} · Framing {t.framing} · Depth {t.depth} · Terminology {t.terminology}</p>
              <blockquote className="whitespace-pre-wrap">{t.quote.speaker}
                {t.quote.startSec != null && ` · ${t.quote.startSec}s`}{t.quote.endSec != null && `–${t.quote.endSec}s`} “{t.quote.text}”</blockquote>
              <p>{t.critique}</p>
              {evaluation.improvements.filter(i => i.turnIndex === t.index && i.correction).map(i =>
                <p key={i.id}><strong>Correction</strong> · {i.correction}</p>)}
            </div>
          </details>
        ))}
        <h5 className="font-medium">Improvement checklist</h5>
        {!!eligible.length && <p className="text-xs">Suada can pull queued learning gaps and rubric scores. Coaching stays here.</p>}
        {eligible.length > 1 && offload(eligible)}
        {!evaluation.improvements.length && <p>No fixes identified.</p>}
        {evaluation.improvements.map(item => (
          <div key={item.id} className="space-y-1 rounded bg-theme-surface p-2">
            <p className="text-xs text-theme-text-dim">Answer {item.turnIndex + 1} · {item.category.replaceAll("_", " ")} · {item.severity} · {item.destination === "suada" ? "Learning gap" : "Interview coaching"} · {item.handoffStatus.replaceAll("_", " ")}</p>
            <p>{item.nodeName && <strong>{item.nodeName} · </strong>}{item.suggestedFix}</p>
            {eligible.includes(item) && offload([item])}
            {item.verifiedAt && <strong>Gap Closed (Verified in Suada)</strong>}
            {item.destination === "suada" && item.handoffStatus === "sent_to_suada" && <PracticeLesson topic={item.conceptTopic} />}
            {item.handoffStatus === "closed" || item.handoffStatus === "dismissed" ?
              <button type="button" className={button} disabled={pending} onClick={() => run(() => checklistAction(item.id, "new"))}>Reopen</button> :
              <div className="flex gap-2">
                <button type="button" className={button} disabled={pending} onClick={() => run(() => checklistAction(item.id, "closed"))}>Mark complete</button>
                <button type="button" className={button} disabled={pending} onClick={() => run(() => checklistAction(item.id, "dismissed"))}>Dismiss</button>
              </div>}
          </div>
        ))}
      </>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
