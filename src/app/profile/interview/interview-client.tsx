"use client";

// PANT-2179: the adaptive career interview's browser surface. Everything
// runs server-side through actions.ts; this component holds the current
// question, the chapter progress and the proposals awaiting the owner's
// yes or no. Only type imports reach into src/lib: the engine itself reads
// node:sqlite and never ships to the browser.
//
// Voice: push-to-talk uses the browser's Web Speech API where it exists
// (Chrome, Edge, Safari) and falls back to pasting a transcript, which is
// also how a recorded voice memo comes in. Either way the text goes up as
// `transcript`, so the engine strips filler and honours spoken controls
// ("skip this chapter", "let's wrap up") the same as the MCP tools do.
import { useRef, useState } from "react";
import {
  completeInterviewAction,
  continueInterviewAction,
  decideProposalsAction,
  resumeInterviewAction,
  startInterviewAction,
} from "./actions";
import type { InterviewChapterProgress, InterviewQuestion } from "@/lib/career-graph/live-interview";
import type { CareerDepthProfile, InterviewControl } from "@/lib/store/career-graph";
import type { InterviewProposal } from "@/lib/store/career-interviews";

type Resumable = { id: number; topic: string; status: string; depthProfile: CareerDepthProfile | null; pendingProposals: number };

const DEPTHS: { id: "auto" | CareerDepthProfile; label: string }[] = [
  { id: "auto", label: "Detect from my graph" },
  { id: "early_career", label: "Early career (coursework, capstone, internships)" },
  { id: "mid_career", label: "Mid career" },
  { id: "staff_exec", label: "Staff / exec (eras, flagships, tradeoffs, leadership)" },
];

const CONTROLS: { id: InterviewControl; label: string }[] = [
  { id: "keep_going", label: "Keep going" },
  { id: "skip_chapter", label: "Skip chapter" },
  { id: "wrap_up", label: "Wrap up" },
];

// The Web Speech API is not in every TypeScript DOM lib; only what this file uses.
type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
function speechRecognition(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function InterviewClient({ resumable }: { resumable: Resumable[] }) {
  const [sessionId, setSessionId] = useState<number | null>(null);
  const [depth, setDepth] = useState<"auto" | CareerDepthProfile>("auto");
  const [depthNote, setDepthNote] = useState<string | null>(null);
  const [question, setQuestion] = useState<InterviewQuestion | null>(null);
  const [chapter, setChapter] = useState<InterviewChapterProgress | null>(null);
  const [pending, setPending] = useState<InterviewProposal[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [answer, setAnswer] = useState("");
  const [fromVoice, setFromVoice] = useState(false);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const recognition = useRef<Recognition | null>(null);

  function showPending(list: InterviewProposal[]) {
    setPending(list);
    setSelected(new Set(list.map((p) => p.id)));
  }

  async function run<T>(call: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>, onOk: (data: T) => void) {
    setBusy(true);
    setError(null);
    const result = await call();
    setBusy(false);
    if (result.ok) onOk(result.data);
    else setError(result.error);
  }

  function start() {
    void run(
      () => startInterviewAction({ depthProfile: depth, modality: "text" }),
      (state) => {
        setSessionId(state.session.id);
        setQuestion(state.question);
        setChapter(state.chapter ?? null);
        setDepthNote(state.depth ? `${state.depth.profile.replace("_", " ")}: ${state.depth.signals.join("; ")}` : null);
        showPending(state.pendingProposals ?? []);
        setDone(false);
      },
    );
  }

  function resume(id: number) {
    void run(
      () => resumeInterviewAction(id),
      (state) => {
        setSessionId(state.session.id);
        setQuestion(state.question);
        setChapter(state.chapter ?? null);
        showPending(state.pendingProposals ?? []);
        setDone(false);
      },
    );
  }

  function send(control?: InterviewControl) {
    if (sessionId === null) return;
    const text = answer.trim();
    const input = { sessionId, control, ...(text ? (fromVoice ? { transcript: text } : { answer: text }) : {}) };
    void run(
      () => continueInterviewAction(input),
      (turn) => {
        setAnswer("");
        setFromVoice(false);
        setQuestion(turn.question);
        setChapter(turn.chapter ?? null);
        showPending(turn.pendingProposals);
        setNotice(turn.note ?? null);
        if (turn.completed) setDone(true);
      },
    );
  }

  function decide(confirm: number[], reject: number[]) {
    if (sessionId === null) return;
    void run(
      () => decideProposalsAction({ sessionId, confirm, reject }),
      (decided) => {
        showPending(decided.pending);
        setNotice(`Saved ${decided.confirmed.length} to your graph, discarded ${decided.rejected.length}.`);
      },
    );
  }

  function finish() {
    if (sessionId === null) return;
    void run(
      () => completeInterviewAction({ sessionId }),
      (completed) => {
        setDone(true);
        setQuestion(null);
        showPending(completed.pendingProposals);
        setNotice(`Interview complete. ${completed.remainingGaps.totals.missingFacets} gaps left for next time.`);
      },
    );
  }

  function toggleTalk() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Ctor = speechRecognition();
    if (!Ctor) {
      setError("This browser has no speech recognition. Paste a voice memo transcript instead.");
      setFromVoice(true);
      return;
    }
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = false;
    const base = answer ? `${answer} ` : "";
    rec.onresult = (event) => {
      const heard = Array.from(event.results, (r) => r[0]?.transcript ?? "").join(" ");
      setAnswer(base + heard.trim());
    };
    rec.onend = () => setListening(false);
    recognition.current = rec;
    setFromVoice(true);
    setListening(true);
    rec.start();
  }

  if (sessionId === null) {
    return (
      <section className="my-4">
        <label className="block">
          Depth{" "}
          <select value={depth} onChange={(e) => setDepth(e.target.value as typeof depth)} className="border p-1">
            {DEPTHS.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={start} className="my-2 border px-3 py-1">
          Start interview
        </button>
        {resumable.length > 0 && (
          <ul className="my-4">
            {resumable.map((r) => (
              <li key={r.id}>
                <button type="button" disabled={busy} onClick={() => resume(r.id)} className="underline">
                  Resume “{r.topic}” ({r.status}
                  {r.depthProfile ? `, ${r.depthProfile.replace("_", " ")}` : ""}, {r.pendingProposals} to confirm)
                </button>
              </li>
            ))}
          </ul>
        )}
        {error && <p className="text-red-600">{error}</p>}
      </section>
    );
  }

  return (
    <section className="my-4">
      {depthNote && <p className="text-sm opacity-75">Depth {depthNote}</p>}
      {chapter && (
        <p className="text-sm font-medium">
          Chapter {chapter.index} of {chapter.total}: {chapter.title} ({chapter.asked}/{chapter.budget} questions)
        </p>
      )}
      {question ? (
        <p className="my-3 text-lg">{question.text}</p>
      ) : (
        <p className="my-3">{done ? "This interview is finished." : "No more questions. Wrap up to finish."}</p>
      )}
      {!done && (
        <>
          <textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            rows={5}
            className="w-full border p-2"
            placeholder="Type your answer, hold a conversation by voice, or paste a voice memo transcript"
          />
          <label className="text-sm">
            <input type="checkbox" checked={fromVoice} onChange={(e) => setFromVoice(e.target.checked)} /> This is a voice
            transcript
          </label>
          <div className="my-2 flex flex-wrap gap-2">
            <button type="button" onClick={toggleTalk} disabled={busy} className="border px-3 py-1">
              {listening ? "Stop talking" : "Push to talk"}
            </button>
            <button type="button" onClick={() => send()} disabled={busy || !answer.trim()} className="border px-3 py-1">
              Send
            </button>
            {CONTROLS.map((c) => (
              <button key={c.id} type="button" onClick={() => send(c.id)} disabled={busy} className="border px-3 py-1">
                {c.label}
              </button>
            ))}
            <button type="button" onClick={finish} disabled={busy} className="border px-3 py-1">
              Complete
            </button>
          </div>
        </>
      )}
      {notice && <p className="text-sm">{notice}</p>}
      {error && <p className="text-red-600">{error}</p>}
      {pending.length > 0 && (
        <div className="my-4 border-t pt-2">
          <h2 className="font-semibold">Waiting for your confirmation</h2>
          <ul>
            {pending.map((p) => (
              <li key={p.id}>
                <label>
                  <input
                    type="checkbox"
                    checked={selected.has(p.id)}
                    onChange={(e) => {
                      const next = new Set(selected);
                      if (e.target.checked) next.add(p.id);
                      else next.delete(p.id);
                      setSelected(next);
                    }}
                  />{" "}
                  {p.label}
                </label>
              </li>
            ))}
          </ul>
          <div className="my-2 flex gap-2">
            <button
              type="button"
              disabled={busy || selected.size === 0}
              onClick={() => decide([...selected], [])}
              className="border px-3 py-1"
            >
              Confirm selected
            </button>
            <button
              type="button"
              disabled={busy || selected.size === 0}
              onClick={() => decide([], [...selected])}
              className="border px-3 py-1"
            >
              Reject selected
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
