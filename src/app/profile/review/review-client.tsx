"use client";

// PANT-2180: approve / edit / dismiss for the consolidation queue. Every
// candidate shows where it came from (the episode and the passage it rests
// on). An edit replaces the candidate's payload (same kind) before it is
// approved; the engine re-checks it and reports a bad edit instead of
// writing it.
import { useState } from "react";
import type { ConsolidationDecision } from "@/lib/episodes/consolidate";
import type { ConsolidationPayload, ConsolidationProposal } from "@/lib/store/episodes";
import { decideReviewAction, listPendingAction, runConsolidationAction } from "./actions";

/** Exported for tests: what the queue says about a candidate's origin. */
export function provenanceLine(p: ConsolidationProposal["provenance"]): string {
  const where = [p.source, p.title || p.externalId, p.occurredAt.slice(0, 10)].filter(Boolean).join(" · ");
  return `${where}${p.filePath ? ` · ${p.filePath}` : ""} · read by ${p.extractor === "agent" ? "an agent" : "rules"}`;
}

/** Exported for tests: parses an edited payload, keeping the candidate's kind. */
export function parseEditedPayload(text: string, kind: ConsolidationProposal["kind"]): ConsolidationPayload {
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The edit must be a JSON object");
  if ((parsed as { kind?: unknown }).kind !== kind) throw new Error(`The edit must keep kind "${kind}"`);
  return parsed as ConsolidationPayload;
}

function Candidate({
  proposal,
  busy,
  decide,
}: {
  proposal: ConsolidationProposal;
  busy: boolean;
  decide: (decision: ConsolidationDecision) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(proposal.label);
  const [payload, setPayload] = useState(JSON.stringify(proposal.payload, null, 2));
  const [problem, setProblem] = useState<string | null>(null);

  async function approveEdit() {
    try {
      const edited = parseEditedPayload(payload, proposal.kind);
      setProblem(null);
      await decide({ approve: [proposal.id], edits: [{ id: proposal.id, payload: edited, label }] });
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <li className="my-3 border p-3">
      <p>
        <span className="text-sm opacity-75">{proposal.kind}</span> {proposal.label}
      </p>
      <p className="text-sm opacity-75">{provenanceLine(proposal.provenance)}</p>
      <blockquote className="my-1 whitespace-pre-wrap border-l pl-3 text-sm">{proposal.provenance.passage}</blockquote>
      {editing && (
        <div className="my-2">
          <input aria-label="Label" value={label} onChange={(e) => setLabel(e.target.value)} className="w-full border p-1" />
          <textarea aria-label="Payload" value={payload} onChange={(e) => setPayload(e.target.value)} rows={8} className="my-1 w-full border p-1 font-mono text-sm" />
          {problem && <p className="text-sm text-theme-tier-red">{problem}</p>}
        </div>
      )}
      <div className="flex gap-2">
        {editing ? (
          <>
            <button type="button" disabled={busy} onClick={approveEdit} className="border px-3 py-1">
              Save and approve
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(false)} className="border px-3 py-1">
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={() => decide({ approve: [proposal.id] })} className="border px-3 py-1">
              Approve
            </button>
            <button type="button" disabled={busy} onClick={() => setEditing(true)} className="border px-3 py-1">
              Edit
            </button>
            <button type="button" disabled={busy} onClick={() => decide({ dismiss: [proposal.id] })} className="border px-3 py-1">
              Dismiss
            </button>
          </>
        )}
      </div>
    </li>
  );
}

export function ReviewClient({ initial }: { initial: ConsolidationProposal[] }) {
  const [proposals, setProposals] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function refresh() {
    const listed = await listPendingAction();
    if (listed.ok) setProposals(listed.data);
  }

  async function decide(decision: ConsolidationDecision) {
    setBusy(true);
    const result = await decideReviewAction(decision);
    if (!result.ok) setMessage(result.error);
    else {
      const { approved, dismissed, errors } = result.data;
      setMessage(
        [`${approved.length} approved, ${dismissed.length} dismissed.`, ...errors.map((e) => `#${e.id}: ${e.error}`)].join(" "),
      );
    }
    await refresh();
    setBusy(false);
  }

  async function consolidate() {
    setBusy(true);
    const result = await runConsolidationAction();
    setMessage(result.ok ? `Read ${result.data.episodes} episodes, staged ${result.data.staged} new candidates.` : result.error);
    await refresh();
    setBusy(false);
  }

  return (
    <section>
      <div className="my-2 flex gap-2">
        <button type="button" disabled={busy} onClick={consolidate} className="border px-3 py-1">
          Read new episodes
        </button>
        <button type="button" disabled={busy || !proposals.length} onClick={() => decide({ approve: "all" })} className="border px-3 py-1">
          Approve all
        </button>
      </div>
      {message && <p className="my-2 text-sm">{message}</p>}
      {!proposals.length && <p>Nothing waiting for review.</p>}
      <ul>
        {proposals.map((proposal) => (
          <Candidate key={proposal.id} proposal={proposal} busy={busy} decide={decide} />
        ))}
      </ul>
    </section>
  );
}
