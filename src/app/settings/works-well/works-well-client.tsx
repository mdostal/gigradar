"use client";

// The one next step per partner on "Works well with GigRadar" (PANT-4914).
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { wakeRouter } from "@/app/navigation-wake";
import { connectAddressAction, recheckPluginsAction, setPluginEnabledAction } from "../plugins/actions";
import { NoteLine, PartnerKeyForm, type Note } from "../plugins/plugins-client";
import { INPUT, PRIMARY } from "../plugins/styles";

const LOOK_AGAIN_MS = 5000;
const QUIET = "w-fit cursor-pointer text-sm text-theme-text-dim underline hover:text-theme-text";

/** Looks again when the owner comes back from installing or signing in, at most every five seconds. */
export function LookAgainOnReturn() {
  const router = useRouter();
  useEffect(() => {
    let last = Date.now();
    const look = () => {
      if (document.visibilityState !== "visible" || Date.now() - last < LOOK_AGAIN_MS) return;
      last = Date.now();
      router.refresh();
      wakeRouter();
    };
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [router]);
  return null;
}

export function EnableStep({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<Note>(null);
  return (
    <div className="flex flex-col gap-2">
      <button type="button" className={`${PRIMARY} w-fit`} disabled={isPending} onClick={() => startTransition(async () => {
        const result = await setPluginEnabledAction(id, true);
        setNote(result.ok ? null : { tone: "error", text: result.error });
        router.refresh();
      })}>
        {isPending ? "Switching on…" : `Switch ${name} on`}
      </button>
      <NoteLine note={note} />
    </div>
  );
}

export function RecheckStep({ name }: { name: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  return (
    <button type="button" className={`${PRIMARY} w-fit`} disabled={isPending} aria-label={`Check ${name} again`} onClick={() => startTransition(async () => {
      await recheckPluginsAction();
      router.refresh();
    })}>
      {isPending ? "Checking…" : "Check again"}
    </button>
  );
}

/** Sign up or sign in on the partner's site; the key field is here when the owner comes back. */
export function SignUpStep({ id, name, url, help }: { id: string; name: string; url: string; help: string }) {
  const [open, setOpen] = useState(false);
  if (open) {
    return (
      <div className="flex flex-col gap-2">
        <PartnerKeyForm id={id} name={name} help={help} saved={false} primary />
        <a className={QUIET} href={url} target="_blank" rel="noreferrer">Open {name} again</a>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <a className={`${PRIMARY} w-fit`} href={url} target="_blank" rel="noreferrer" onClick={() => setOpen(true)}>Sign up or sign in</a>
      <button type="button" className={QUIET} onClick={() => setOpen(true)}>I have a key</button>
    </div>
  );
}

export function CommandStep({ id, name, command, after, suggested }: { id: string; name: string; command: string; after: string[]; suggested: string | null }) {
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState<Note>(null);
  if (running && suggested !== null) {
    return (
      <div className="flex flex-col gap-2">
        <AddressStep id={id} name={name} suggested={suggested} />
        <button type="button" className={QUIET} onClick={() => setRunning(false)}>Back to installing</button>
      </div>
    );
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setNote({ tone: "ok", text: "Copied. Paste it into a terminal." });
    } catch {
      setNote({ tone: "error", text: "Could not copy. Select the command and copy it by hand." });
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <pre tabIndex={0} aria-label={`Install command for ${name}`} className="overflow-x-auto rounded-md border border-theme-surface-border bg-theme-surface-raised p-2 font-theme-mono text-xs text-theme-text">
        <code>{command}</code>
      </pre>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <button type="button" className={`${PRIMARY} w-fit`} onClick={copy}>Copy install command</button>
        {suggested !== null && <button type="button" className={QUIET} onClick={() => setRunning(true)}>It is already running</button>}
      </div>
      <NoteLine note={note} />
      <ol className="list-decimal space-y-1 pl-5 text-sm text-theme-text-dim">
        <li>Run the command in a terminal.</li>
        {after.map((line) => <li key={line}>{line}</li>)}
      </ol>
    </div>
  );
}

export function AddressStep({ id, name, suggested }: { id: string; name: string; suggested: string }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [address, setAddress] = useState(suggested);
  const [note, setNote] = useState<Note>(null);
  return (
    <form className="flex flex-col gap-2" onSubmit={(e) => {
      e.preventDefault();
      startTransition(async () => {
        const result = await connectAddressAction(id, address);
        setNote(result.ok ? null : { tone: "error", text: result.error });
        router.refresh();
      });
    }}>
      <div className="flex flex-wrap items-center gap-2 text-sm text-theme-text">
        <label className="flex max-w-full flex-wrap items-center gap-2">
          Address of {name}
          <input type="url" className={`${INPUT} w-60 max-w-full font-theme-mono`} value={address} onChange={(e) => setAddress(e.target.value)} />
        </label>
        <button type="submit" className={PRIMARY} disabled={isPending || !address.trim()}>{isPending ? "Checking…" : `Connect ${name}`}</button>
      </div>
      <NoteLine note={note} />
    </form>
  );
}
