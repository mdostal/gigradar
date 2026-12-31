"use client";

// Settings → Plugins controls (PANT-3931): the on/off switch and address
// per plugin, "Check again", and moving a source's session to Portunus.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { connectPluginAction, forgetPluginKeyAction, moveSessionAction, recheckPluginsAction, setPluginEnabledAction, setPluginUrlAction } from "./actions";

const INPUT = "rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-sm text-theme-text";
const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";

type Note = { tone: "ok" | "error"; text: string } | null;

function NoteLine({ note }: { note: Note }) {
  if (!note) return null;
  return <p role="status" className={`text-sm ${note.tone === "ok" ? "text-theme-tier-green" : "text-theme-tier-red"}`}>{note.text}</p>;
}

export function CheckAgainButton() {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  return (
    <button
      type="button"
      className={BUTTON}
      disabled={isPending}
      onClick={() => startTransition(async () => {
        await recheckPluginsAction();
        router.refresh();
      })}
    >
      {isPending ? "Checking…" : "Check again"}
    </button>
  );
}

export function PluginControls({ id, name, enabled, url, hasAddress }: {
  id: string;
  name: string;
  enabled: boolean;
  /** The address saved in config for this plugin, or "" when it uses the env var or default. */
  url: string;
  hasAddress: boolean;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [address, setAddress] = useState(url);
  const [note, setNote] = useState<Note>(null);

  function toggle(next: boolean) {
    startTransition(async () => {
      const result = await setPluginEnabledAction(id, next);
      setNote(result.ok ? null : { tone: "error", text: result.error });
      router.refresh();
    });
  }

  function saveAddress() {
    startTransition(async () => {
      const result = await setPluginUrlAction(id, address);
      setNote(result.ok ? { tone: "ok", text: address.trim() ? "Address saved." : "Address cleared; using the default." } : { tone: "error", text: result.error });
      router.refresh();
    });
  }

  return (
    <div className="flex flex-col gap-2">
      <label className="flex items-center gap-2 text-sm text-theme-text">
        <input type="checkbox" checked={enabled} disabled={isPending} onChange={(e) => toggle(e.target.checked)} aria-label={`Use ${name}`} />
        Use {name}
      </label>
      {hasAddress && enabled && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-theme-text">
          <label className="flex max-w-full flex-wrap items-center gap-2" title="Where this page checks the plugin's health">
            Address to check
            <input
              className={`${INPUT} w-72 max-w-full font-theme-mono`}
              value={address}
              placeholder="Default or env var"
              maxLength={300}
              onChange={(e) => setAddress(e.target.value)}
            />
          </label>
          <button type="button" className={BUTTON} disabled={isPending || address.trim() === url} onClick={saveAddress}>Save address</button>
        </div>
      )}
      <NoteLine note={note} />
    </div>
  );
}

/** Paste a partner's key and connect (PANT-4914). The saved key is never sent back to this page. */
export function PartnerKeyForm({ id, name, help, saved }: { id: string; name: string; help: string; saved: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [key, setKey] = useState("");
  const [note, setNote] = useState<Note>(null);
  const helpId = `${id}-key-help`;

  function connect() {
    startTransition(async () => {
      const result = await connectPluginAction(id, key);
      if (result.ok) {
        setKey("");
        setNote({ tone: "ok", text: result.data.connected ? "Connected." : `Key saved. ${result.data.detail}` });
      } else setNote({ tone: "error", text: result.error });
      router.refresh();
    });
  }

  function forget() {
    startTransition(async () => {
      const result = await forgetPluginKeyAction(id);
      setNote(result.ok ? { tone: "ok", text: `Key removed. To end it on both sides, remove GigRadar in ${name} too.` } : { tone: "error", text: result.error });
      router.refresh();
    });
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); connect(); }}>
      <div className="flex flex-wrap items-center gap-2 text-sm text-theme-text">
        <label className="flex max-w-full flex-wrap items-center gap-2">
          Key from {name}
          <input
            type="password"
            autoComplete="off"
            className={`${INPUT} w-64 max-w-full font-theme-mono`}
            value={key}
            maxLength={4096}
            placeholder={saved ? "A key is saved" : ""}
            aria-describedby={helpId}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        <button type="submit" className={BUTTON} disabled={isPending || !key.trim()}>{isPending ? "Checking…" : saved ? "Replace key" : "Connect"}</button>
        {saved && <button type="button" className={BUTTON} disabled={isPending} onClick={forget}>Remove key</button>}
      </div>
      <p id={helpId} className="text-xs text-theme-text-dim">{help}</p>
      <NoteLine note={note} />
    </form>
  );
}

export function SessionMoveButton({ sourceId, to }: { sourceId: string; to: "local" | "portunus" }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<Note>(null);
  return (
    <span className="flex flex-col items-end gap-1">
      <button
        type="button"
        className={BUTTON}
        disabled={isPending}
        onClick={() => startTransition(async () => {
          const result = await moveSessionAction(sourceId, to);
          setNote(result.ok ? { tone: "ok", text: result.data } : { tone: "error", text: result.error });
          router.refresh();
        })}
      >
        {isPending ? "Moving…" : to === "portunus" ? "Move to Portunus" : "Move back to local vault"}
      </button>
      <NoteLine note={note} />
    </span>
  );
}
