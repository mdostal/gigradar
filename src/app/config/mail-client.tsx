"use client";

// Mail connection (#294): the connected mailboxes with their health, and a
// guided setup for adding one (Gmail through the owner's own OAuth client,
// or any provider over IMAP with an app password). A standalone component,
// like match-quality-client.tsx: it saves through its own Server Actions
// and never shares draft state with the big config form.
import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { disconnectGmailSendAction, startGmailOAuthAction, startGmailSendOAuthAction } from "./actions";
import { addMailboxAction, removeMailboxAction, saveGmailClientAction, saveSchedulingPolicyAction, setMailboxPasswordAction, verifyMailboxAction } from "./mail-actions";
import { FiledReceiptsList, ReceiptFilingSettingsRow } from "./receipt-filing-client";
import type { MailCoverage, MailboxStatus } from "@/lib/inbox/mailboxes";
import type { ReceiptFilingOverview } from "@/lib/inbox/receipt-filing";
import type { GmailGrantSummary } from "@/lib/inbox/mailbox-setup";
import { scopeLabel } from "@/lib/auth/oauth-providers/gmail";

import type { SchedulingPolicy } from "@/lib/types";

export interface MailSetup {
  coverage: MailCoverage;
  /** The redirect URI for the port this server is running on. */
  redirectUri: string;
  /** A Google OAuth client id and secret are already saved in `.env`. */
  gmailClientSaved: boolean;
  schedulingPolicy?: SchedulingPolicy;
  sendRedirectUri?: string;
  /** Each mailbox's receipt-filing choice and the move log (#295). */
  filing: ReceiptFilingOverview;
  /** Each Gmail mailbox's granted scopes, by source id (#490). Scope names only. */
  grants?: Record<string, GmailGrantSummary>;
}

const STATE_LABEL: Record<MailboxStatus["state"], string> = {
  connected: "Connected",
  "needs-sign-in": "Needs sign-in",
  failing: "Last read failed",
  "not-checked": "Not verified yet",
};
const STATE_CLASS: Record<MailboxStatus["state"], string> = {
  connected: "bg-theme-tier-green/15 text-theme-tier-green",
  "needs-sign-in": "bg-theme-tier-red/15 text-theme-tier-red",
  failing: "bg-theme-tier-yellow/15 text-theme-tier-yellow",
  "not-checked": "bg-theme-surface-raised text-theme-text-dim",
};

const INPUT = "rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-sm text-theme-text";
const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";
const PRIMARY = "rounded-md bg-theme-accent px-3 py-1.5 text-sm font-semibold text-theme-accent-ink disabled:opacity-50";

function mailboxId(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

type Note = { sourceId?: string; tone: "ok" | "error"; text: string };

function GrantedScopes({ grant }: { grant: GmailGrantSummary }) {
  if (grant.granted.length === 0) return <p className="text-xs text-theme-text-dim">Granted: nothing yet. Connect to Google.</p>;
  return (
    <p className="text-xs text-theme-text-dim" data-testid="granted-scopes">
      Granted: {grant.granted.map(scopeLabel).join(" · ")}
      {grant.sendGranted ? " · separate scheduling-send grant" : ""}
      {grant.missing.length > 0 && (
        <span className="text-theme-tier-yellow"> · missing {grant.missing.map(scopeLabel).join(", ")}</span>
      )}
    </p>
  );
}

export function MailClient({ setup }: { setup: MailSetup }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [note, setNote] = useState<Note | null>(null);
  const [adding, setAdding] = useState<"gmail" | "imap" | null>(null);
  const [mode, setMode] = useState(setup.schedulingPolicy?.mode ?? "on-approval");
  const [autoSenders, setAutoSenders] = useState(setup.schedulingPolicy?.autoSenders?.join(", ") ?? "");
  const [autoStages, setAutoStages] = useState(setup.schedulingPolicy?.autoStages?.join(", ") ?? "");
  const [policyResult, setPolicyResult] = useState("");
  const [clientSaved, setClientSaved] = useState(setup.gmailClientSaved);
  const [gmail, setGmail] = useState({ clientId: "", clientSecret: "", name: "" });
  const [imap, setImap] = useState({ name: "", host: "", port: "993", user: "", password: "" });
  const [newPassword, setNewPassword] = useState<{ sourceId: string; value: string } | null>(null);
  const { coverage } = setup;

  function verify(sourceId: string) {
    startTransition(async () => {
      const result = await verifyMailboxAction(sourceId);
      if (!result.ok) setNote({ sourceId, tone: "error", text: result.error });
      else if (result.data.outcome === "ok") setNote({ sourceId, tone: "ok", text: `Verified: gigradar can read ${result.data.address ?? sourceId}.` });
      else setNote({ sourceId, tone: "error", text: result.data.error ?? "The mailbox could not be read." });
      router.refresh();
    });
  }

  // Back from Google's consent screen: verify the new connection with one read.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get("gmailConnected");
    const failed = params.get("gmailError");
    const sendConnected = params.get("gmail-sendConnected");
    const sendFailed = params.get("gmail-sendError");
    if (!connected && !failed && !sendConnected && !sendFailed) return;
    window.history.replaceState(null, "", window.location.pathname);
    if (sendConnected) setNote({ sourceId: sendConnected, tone: "ok", text: "Gmail send access enabled." });
    else if (sendFailed) setNote({ tone: "error", text: "Google did not complete send consent. Check the send redirect URI and try again." });
    else if (connected) verify(connected);
    else setNote({ tone: "error", text: `Google did not complete the connection (${failed}). Check the redirect URI and the client secret, then connect again.` });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, on arrival from the OAuth callback.
  }, []);

  function connectGoogle(sourceId: string) {
    startTransition(async () => {
      const result = await startGmailOAuthAction(sourceId);
      if (!result.ok) setNote({ sourceId, tone: "error", text: result.error });
      else window.location.href = result.data.authorizationUrl;
    });
  }

  function connectGoogleSend(sourceId: string) {
    startTransition(async () => {
      const result = await startGmailSendOAuthAction(sourceId);
      if (!result.ok) setNote({ sourceId, tone: "error", text: result.error });
      else window.location.href = result.data.authorizationUrl;
    });
  }

  function disconnectGoogleSend(sourceId: string) {
    startTransition(async () => {
      const result = await disconnectGmailSendAction(sourceId);
      setNote(result.ok
        ? { sourceId, tone: "ok", text: "Gmail send access removed from gigradar." }
        : { sourceId, tone: "error", text: result.error });
    });
  }

  function savePolicy() {
    const entries = (text: string) => text.split(",").map((value) => value.trim()).filter(Boolean);
    startTransition(async () => {
      const result = await saveSchedulingPolicyAction({ mode, autoSenders: entries(autoSenders), autoStages: entries(autoStages) });
      setPolicyResult(result.ok ? "Scheduling policy saved." : result.error);
    });
  }

  function saveGmailClient() {
    startTransition(async () => {
      const result = await saveGmailClientAction(gmail.clientId, gmail.clientSecret);
      if (!result.ok) return setNote({ tone: "error", text: result.error });
      setClientSaved(true);
      setGmail((g) => ({ ...g, clientId: "", clientSecret: "" }));
      setNote(null);
    });
  }

  function addGmail() {
    startTransition(async () => {
      const added = await addMailboxAction({ kind: "gmail", id: mailboxId(gmail.name) });
      if (!added.ok) return setNote({ tone: "error", text: added.error });
      const started = await startGmailOAuthAction(added.data.sourceId);
      if (!started.ok) {
        setNote({ sourceId: added.data.sourceId, tone: "error", text: started.error });
        router.refresh();
        return;
      }
      window.location.href = started.data.authorizationUrl;
    });
  }

  function addImap() {
    startTransition(async () => {
      const added = await addMailboxAction({
        kind: "imap", id: mailboxId(imap.name), host: imap.host, port: Number(imap.port), user: imap.user, password: imap.password,
      });
      if (!added.ok) return setNote({ tone: "error", text: added.error });
      setImap({ name: "", host: "", port: "993", user: "", password: "" });
      setAdding(null);
      verify(added.data.sourceId);
    });
  }

  function savePassword() {
    if (!newPassword) return;
    const { sourceId, value } = newPassword;
    startTransition(async () => {
      const result = await setMailboxPasswordAction(sourceId, value);
      if (!result.ok) return setNote({ sourceId, tone: "error", text: result.error });
      setNewPassword(null);
      verify(sourceId);
    });
  }

  function remove(sourceId: string) {
    if (!window.confirm(`Remove the mailbox "${sourceId}"? gigradar stops reading it.`)) return;
    startTransition(async () => {
      const result = await removeMailboxAction(sourceId);
      if (!result.ok) setNote({ sourceId, tone: "error", text: result.error });
      else setNote(null);
      router.refresh();
    });
  }

  return (
    <div className="mt-4 flex flex-col gap-6">
      <p className="text-sm text-theme-text-dim">
        gigradar reads each connected mailbox once a day, and on every scan, for confirmations, rejections, interview invitations and
        replies to your applications. It never sends or deletes mail. A Gmail sign-in also allows drafts and reading your calendar (the
        same grant the google-workspace MCP uses); it moves automatic receipts under a label only if you turn on receipt filing for a mailbox
        below. Connect every address you apply from.
      </p>

      {coverage.outcomesUnread && (
        <p role="alert" className="rounded-md border border-theme-tier-yellow/40 bg-theme-tier-yellow/10 p-3 text-sm text-theme-text">
          You have {coverage.applications} recorded {coverage.applications === 1 ? "application" : "applications"} and no connected mailbox, so
          outcomes are not being read.
        </p>
      )}
      {coverage.unreadAddresses.length > 0 && (
        <div role="alert" className="rounded-md border border-theme-tier-yellow/40 bg-theme-tier-yellow/10 p-3 text-sm text-theme-text">
          Applications were sent from addresses no connected mailbox receives mail for. Replies to them are not seen:
          <ul className="mt-1 list-disc pl-5">
            {coverage.unreadAddresses.map((a) => (
              <li key={a.address}>
                <span className="font-theme-mono">{a.address}</span> ({a.applications} {a.applications === 1 ? "application" : "applications"})
              </li>
            ))}
          </ul>
        </div>
      )}
      {note && !note.sourceId && (
        <p role="status" className={`text-sm ${note.tone === "ok" ? "text-theme-tier-green" : "text-theme-tier-red"}`}>{note.text}</p>
      )}

      <section className="space-y-3 rounded-lg border border-theme-border p-4">
        <h2 className="font-semibold">Scheduling replies</h2>
        <label className="block">
          <span className="mr-2">Sending policy</span>
          <select className={INPUT} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
            <option value="manual">Manual</option>
            <option value="on-approval">On approval</option>
            <option value="auto">Automatic for matching senders or stages</option>
          </select>
        </label>
        {mode === "auto" && (
          <div className="flex flex-wrap gap-3">
            <label>Sender email addresses <input className={INPUT} value={autoSenders} placeholder="Comma-separated"
              onChange={(e) => setAutoSenders(e.target.value)} /></label>
            <label>Application stages <input className={INPUT} value={autoStages} placeholder="screen, interview"
              onChange={(e) => setAutoStages(e.target.value)} /></label>
          </div>
        )}
        <button type="button" className={BUTTON} disabled={isPending} onClick={savePolicy}>Save scheduling policy</button>
        {policyResult && <p role="status">{policyResult}</p>}
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="font-theme-heading text-sm font-semibold text-theme-text">Connected mailboxes</h2>
        {coverage.mailboxes.length === 0 && <p className="text-sm text-theme-text-dim">No mailbox yet. Add one below.</p>}
        {coverage.mailboxes.map((m) => (
          <div key={m.sourceId} data-mailbox={m.sourceId} className="flex flex-col gap-2 rounded-lg border border-theme-surface-border p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-theme-heading text-sm font-semibold text-theme-text">{m.address ?? m.sourceId}</span>
              <span className="font-theme-mono text-xs text-theme-text-dim">
                {m.sourceId} · {m.kind === "imap-mailbox" ? "IMAP" : "Gmail"}{m.enabled ? "" : " · paused"}
              </span>
              <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide ${STATE_CLASS[m.state]}`}>{STATE_LABEL[m.state]}</span>
            </div>
            <p className="text-xs text-theme-text-dim">
              {m.lastRun ? `Last checked ${new Date(m.lastRun.ranAt).toLocaleString()}` : "Never checked"}
              {m.lastOkAt && m.state !== "connected" ? ` · last read that worked ${new Date(m.lastOkAt).toLocaleString()}` : ""}
            </p>
            {m.state !== "connected" && m.lastRun?.error && <p className="text-xs text-theme-tier-red">{m.lastRun.error}</p>}
            {m.kind === "gmail-digest" && setup.grants?.[m.sourceId] && (
              <GrantedScopes grant={setup.grants[m.sourceId]!} />
            )}
            {note?.sourceId === m.sourceId && (
              <p role="status" className={`text-sm ${note.tone === "ok" ? "text-theme-tier-green" : "text-theme-tier-red"}`}>{note.text}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={BUTTON} disabled={isPending} onClick={() => verify(m.sourceId)}>Verify</button>
              {m.kind === "gmail-digest" ? (
                <>
                  {/* #490: a grant short of scopes gets Re-grant in place of Reconnect: the same trip to Google's
                      consent screen in this visible tab, for the full scope set, keeping the mailbox. */}
                  {(setup.grants?.[m.sourceId]?.missing.length ?? 0) > 0 ? (
                    <button type="button" className={PRIMARY} disabled={isPending} onClick={() => connectGoogle(m.sourceId)}>
                      Re-grant: add {setup.grants![m.sourceId]!.missing.map(scopeLabel).join(", ")}
                    </button>
                  ) : (
                    <button type="button" className={BUTTON} disabled={isPending} onClick={() => connectGoogle(m.sourceId)}>
                      {m.state === "connected" ? "Reconnect to Google" : "Connect to Google"}
                    </button>
                  )}
                  <button type="button" className={BUTTON} disabled={isPending || m.state !== "connected"} onClick={() => connectGoogleSend(m.sourceId)}>
                    Enable scheduling sends
                  </button>
                  <button type="button" className={BUTTON} disabled={isPending} onClick={() => disconnectGoogleSend(m.sourceId)}>
                    Remove send access
                  </button>
                </>
              ) : (
                <button type="button" className={BUTTON} disabled={isPending} onClick={() => setNewPassword({ sourceId: m.sourceId, value: "" })}>
                  New app password
                </button>
              )}
              <button type="button" className={BUTTON} disabled={isPending} onClick={() => remove(m.sourceId)}>Remove</button>
            </div>
            {m.kind === "gmail-digest" && (
              <p className="text-xs text-theme-text-dim">
                For optional send access, add <code>{setup.sendRedirectUri}</code> to your Google OAuth client.
              </p>
            )}
            {newPassword?.sourceId === m.sourceId && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password" autoComplete="off" aria-label={`New app password for ${m.sourceId}`} className={INPUT}
                  value={newPassword.value} onChange={(e) => setNewPassword({ sourceId: m.sourceId, value: e.target.value })}
                />
                <button type="button" className={PRIMARY} disabled={isPending || !newPassword.value} onClick={savePassword}>Save and verify</button>
              </div>
            )}
            {setup.filing.mailboxes[m.sourceId] && (
              <ReceiptFilingSettingsRow
                key={JSON.stringify(setup.filing.mailboxes[m.sourceId])}
                sourceId={m.sourceId} kind={m.kind} settings={setup.filing.mailboxes[m.sourceId]!}
                onReconnect={() => connectGoogle(m.sourceId)}
              />
            )}
          </div>
        ))}
      </section>

      <FiledReceiptsList moves={setup.filing.moves} />

      <section className="flex flex-col gap-3">
        <h2 className="font-theme-heading text-sm font-semibold text-theme-text">Add a mailbox</h2>
        <div className="flex gap-2">
          <button type="button" className={adding === "gmail" ? PRIMARY : BUTTON} onClick={() => setAdding("gmail")}>Gmail or Google Workspace</button>
          <button type="button" className={adding === "imap" ? PRIMARY : BUTTON} onClick={() => setAdding("imap")}>Any other provider (IMAP)</button>
        </div>

        {adding === "gmail" && (
          <ol className="flex list-decimal flex-col gap-3 pl-5 text-sm text-theme-text">
            {clientSaved ? (
              <li>
                A Google OAuth client is already saved. Every Gmail mailbox signs in through it, so there is nothing to create again.{" "}
                <button type="button" className="underline" onClick={() => setClientSaved(false)}>Use a different client</button>
              </li>
            ) : (
              <>
                <li>
                  Open <a className="underline" href="https://console.cloud.google.com/" target="_blank" rel="noreferrer">console.cloud.google.com</a> and
                  create a project (any name).
                </li>
                <li>
                  Under <b>APIs &amp; Services → OAuth consent screen</b>, choose <b>External</b>, add the scopes{" "}
                  <span className="font-theme-mono">gmail.readonly</span>, <span className="font-theme-mono">gmail.compose</span> (drafts) and{" "}
                  <span className="font-theme-mono">calendar.readonly</span>, leave the app in Testing, and add
                  each address you will connect as a test user. If you will turn on receipt filing for a Gmail mailbox, also add{" "}
                  <span className="font-theme-mono">https://www.googleapis.com/auth/gmail.modify</span>; gigradar asks for it only for a
                  mailbox with filing on.
                </li>
                <li>
                  Under <b>APIs &amp; Services → Credentials → Create credentials → OAuth client ID</b>, choose <b>Desktop app</b>. It needs no
                  redirect URI and works on whatever port gigradar gets. If you already have a <b>Web application</b> client, it has to list
                  exactly this redirect URI:
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <code data-testid="redirect-uri" className="rounded bg-theme-surface-raised px-2 py-1 font-theme-mono text-xs">{setup.redirectUri}</code>
                    <button type="button" className={BUTTON} onClick={() => void navigator.clipboard?.writeText(setup.redirectUri)}>Copy</button>
                  </div>
                  <span className="text-xs text-theme-text-dim">
                    With a Web application client, also set GIGRADAR_PORT to a free port so this URI stays the same on every launch.
                  </span>
                </li>
                <li>Under <b>APIs &amp; Services → Library</b>, find <b>Gmail API</b> and <b>Google Calendar API</b> and press <b>Enable</b> on each.</li>
                <li>
                  Paste the client ID and client secret Google shows you. They are stored encrypted in your data directory&apos;s .env, never in
                  config.json.
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <input aria-label="Client ID" placeholder="Client ID" autoComplete="off" className={`${INPUT} w-72`} value={gmail.clientId} onChange={(e) => setGmail({ ...gmail, clientId: e.target.value })} />
                    <input aria-label="Client secret" placeholder="Client secret" type="password" autoComplete="off" className={INPUT} value={gmail.clientSecret} onChange={(e) => setGmail({ ...gmail, clientSecret: e.target.value })} />
                    <button type="button" className={PRIMARY} disabled={isPending || !gmail.clientId.trim() || !gmail.clientSecret.trim()} onClick={saveGmailClient}>Save client</button>
                  </div>
                </li>
              </>
            )}
            <li>
              Name this mailbox and sign in to it at Google. gigradar then reads it once to verify the connection.
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <input aria-label="Mailbox name" placeholder="for example personal-gmail" className={INPUT} value={gmail.name} onChange={(e) => setGmail({ ...gmail, name: e.target.value })} />
                <button type="button" className={PRIMARY} disabled={isPending || !clientSaved || !mailboxId(gmail.name)} onClick={addGmail}>Add and connect</button>
              </div>
            </li>
          </ol>
        )}

        {adding === "imap" && (
          <div className="flex flex-col gap-3 text-sm text-theme-text">
            <p className="text-theme-text-dim">
              For providers and accounts without an OAuth client. Create an app password at your mail provider (not your normal password) and
              enter it here: it is stored encrypted in your data directory&apos;s .env, and config.json only names the env var. gigradar opens
              the inbox read-only unless you turn on receipt filing for it.
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="flex flex-col gap-1">Mailbox name<input className={INPUT} placeholder="for example work-mail" value={imap.name} onChange={(e) => setImap({ ...imap, name: e.target.value })} /></label>
              <label className="flex flex-col gap-1">Username (usually the address)<input className={INPUT} autoComplete="off" value={imap.user} onChange={(e) => setImap({ ...imap, user: e.target.value })} /></label>
              <label className="flex flex-col gap-1">IMAP server<input className={INPUT} placeholder="imap.example.com" value={imap.host} onChange={(e) => setImap({ ...imap, host: e.target.value })} /></label>
              <label className="flex flex-col gap-1">Port (TLS)<input className={INPUT} inputMode="numeric" value={imap.port} onChange={(e) => setImap({ ...imap, port: e.target.value })} /></label>
              <label className="flex flex-col gap-1">App password<input className={INPUT} type="password" autoComplete="off" value={imap.password} onChange={(e) => setImap({ ...imap, password: e.target.value })} /></label>
            </div>
            <div>
              <button type="button" className={PRIMARY} disabled={isPending || !mailboxId(imap.name) || !imap.host.trim() || !imap.user.trim() || !imap.password} onClick={addImap}>
                Add and verify
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
