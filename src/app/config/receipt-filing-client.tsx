"use client";

// Receipt filing on /config/mail (#295): each mailbox's own switch (off
// until its owner turns it on), and the log of what was moved, with an
// Undo for every move. The log shows ids and the application's name, never
// mail text.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { saveReceiptFilingAction, undoMailMoveAction } from "./mail-actions";
import type { FiledReceipt, ReceiptFilingSettings } from "@/lib/inbox/receipt-filing";

const INPUT = "rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-sm text-theme-text";
const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";

/** One mailbox's filing choice. `onReconnect` starts Google's consent screen when the saved choice needs a wider grant. */
export function ReceiptFilingSettingsRow({ sourceId, kind, settings, onReconnect }: {
  sourceId: string;
  kind: string | undefined;
  settings: ReceiptFilingSettings;
  onReconnect: () => void;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [draft, setDraft] = useState(settings);
  const [note, setNote] = useState<{ tone: "ok" | "error"; text: string; reconnect?: boolean } | null>(null);
  const isGmail = kind !== "imap-mailbox";
  const changed = draft.enabled !== settings.enabled || draft.dryRun !== settings.dryRun || draft.label.trim() !== settings.label;

  function save() {
    startTransition(async () => {
      const result = await saveReceiptFilingAction(sourceId, draft);
      if (!result.ok) return setNote({ tone: "error", text: result.error });
      if (result.data.reconnect) {
        setNote({ tone: "error", reconnect: true, text: "Saved. Google has only let gigradar read this mailbox so far. Connect it again and allow gigradar to change labels; until then nothing is moved." });
      } else if (!draft.enabled) setNote({ tone: "ok", text: "Saved. gigradar leaves this mailbox's mail where it is." });
      else if (draft.dryRun) setNote({ tone: "ok", text: "Saved. After the next read, the list below shows what would move. Nothing in the mailbox changes." });
      else setNote({ tone: "ok", text: "Saved. Receipts are filed after each read." });
      router.refresh();
    });
  }

  return (
    <fieldset data-receipt-filing={sourceId} className="flex flex-col gap-2 border-t border-theme-surface-border pt-3 text-sm text-theme-text">
      <legend className="sr-only">Receipt filing for {sourceId}</legend>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
        <span>
          File automatic &quot;application received&quot; receipts under a {isGmail ? "label" : "folder"} and take them out of the inbox
          <span className="block text-xs text-theme-text-dim">
            Off unless you turn it on. Only a receipt gigradar is sure about, for an application it has on record, is moved. Rejections,
            interview and assessment requests, questions and anything it is unsure of stay in the inbox. Nothing is deleted, and every
            move can be undone below.
            {isGmail
              ? " Turning this on needs Google's wider gmail.modify permission, which gigradar asks for only then."
              : " Turning this on makes gigradar open the inbox for changes; the server must support moving messages."}
          </span>
        </span>
      </label>
      {draft.enabled && (
        <div className="flex flex-wrap items-center gap-3 pl-6">
          <label className="flex items-center gap-2">
            {isGmail ? "Label" : "Folder"}
            <input className={`${INPUT} w-56`} value={draft.label} maxLength={100} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={draft.dryRun} onChange={(e) => setDraft({ ...draft, dryRun: e.target.checked })} />
            Dry run: only list what would move
          </label>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 pl-6">
        <button type="button" className={BUTTON} disabled={isPending || !changed} onClick={save}>Save filing choice</button>
        {note?.reconnect && <button type="button" className={BUTTON} disabled={isPending} onClick={onReconnect}>Connect to Google again</button>}
      </div>
      {note && <p role="status" className={`pl-6 text-sm ${note.tone === "ok" ? "text-theme-tier-green" : "text-theme-tier-red"}`}>{note.text}</p>}
    </fieldset>
  );
}

const STATE_TEXT: Record<FiledReceipt["state"], string> = {
  moved: "Filed",
  undone: "Put back",
  "would-move": "Would file (dry run)",
  failed: "Could not file",
};

/** The move log: one row per message, with the id the mailbox knows it by. */
export function FiledReceiptsList({ moves }: { moves: FiledReceipt[] }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [problem, setProblem] = useState<{ id: number; text: string } | null>(null);

  function undo(id: number) {
    startTransition(async () => {
      const result = await undoMailMoveAction(id);
      setProblem(result.ok ? null : { id, text: result.error });
      router.refresh();
    });
  }

  return (
    <section id="filed-receipts" className="flex flex-col gap-3">
      <h2 className="font-theme-heading text-sm font-semibold text-theme-text">Filed receipts</h2>
      {moves.length === 0 ? (
        <p className="text-sm text-theme-text-dim">Nothing has been filed. Turn filing on for a mailbox above to start, or use its dry run to see what would move first.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-theme-text">
            <thead className="text-xs text-theme-text-dim">
              <tr><th className="py-1 pr-3">When</th><th className="py-1 pr-3">Application</th><th className="py-1 pr-3">Mailbox</th><th className="py-1 pr-3">Message id</th><th className="py-1 pr-3">Label</th><th className="py-1 pr-3">State</th><th /></tr>
            </thead>
            <tbody>
              {moves.map((move) => (
                <tr key={move.id} data-mail-move={move.id} className="border-t border-theme-surface-border align-top">
                  <td className="py-1 pr-3 whitespace-nowrap">{new Date(move.at).toLocaleString()}</td>
                  <td className="py-1 pr-3">{move.title ? `${move.title}${move.company ? `, ${move.company}` : ""}` : "(application no longer stored)"}</td>
                  <td className="py-1 pr-3">{move.mailbox}</td>
                  <td className="py-1 pr-3 font-theme-mono text-xs">{move.messageId}</td>
                  <td className="py-1 pr-3">{move.label}</td>
                  <td className="py-1 pr-3">
                    {STATE_TEXT[move.state]}
                    {move.detail && <span className="block text-xs text-theme-tier-red">{move.detail}</span>}
                    {problem?.id === move.id && !move.detail && <span role="status" className="block text-xs text-theme-tier-red">{problem.text}</span>}
                  </td>
                  <td className="py-1 text-right">
                    {move.state === "moved" && <button type="button" className={BUTTON} disabled={isPending} onClick={() => undo(move.id)}>Undo</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
