"use client";

// Accounts registry (PANT-1941, #349): every board, network and public
// profile the owner keeps an account on, with health derived from what
// gigradar already records (session, tracker sync, source scan, profile
// snapshot) and the platform's own profile, program and notification pages.
// A standalone component like mail-client.tsx: it saves through its own
// Server Actions and never shares draft state with the big config form.
// Everything shown is the RAW config: a sign-in reference is an
// "env:VAR_NAME" name, never a value.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { removeAccountAction, saveAccountAction } from "./account-actions";
import { ACCOUNT_SIGN_IN_METHODS } from "@/lib/accounts/sign-in";
import type { AccountHealth, HealthSignal, SignalStatus } from "@/lib/accounts/health";
import type { AccountOffer } from "@/lib/accounts/offers";
import type { PlatformDescriptor, PlatformPage } from "@/lib/accounts/platforms";
import type { AccountConfig, AccountSignInMethod } from "@/lib/types";

export interface AccountsSetup {
  accounts: AccountConfig[];
  invalid: { index: number; error: string }[];
  health: AccountHealth[];
  offers: AccountOffer[];
  platforms: PlatformDescriptor[];
}

const INPUT = "rounded-md border border-theme-surface-border bg-theme-surface px-2 py-1 text-sm text-theme-text";
const BUTTON = "rounded-md border border-theme-surface-border px-3 py-1 text-sm text-theme-text hover:bg-theme-surface-raised disabled:opacity-50";
const PRIMARY = "rounded-md bg-theme-accent px-3 py-1.5 text-sm font-semibold text-theme-accent-ink disabled:opacity-50";

const OVERALL_LABEL: Record<AccountHealth["overall"], string> = { healthy: "Healthy", attention: "Needs attention", unknown: "Nothing reported yet" };
const OVERALL_CLASS: Record<AccountHealth["overall"], string> = {
  healthy: "bg-theme-tier-green/15 text-theme-tier-green",
  attention: "bg-theme-tier-yellow/15 text-theme-tier-yellow",
  unknown: "bg-theme-surface-raised text-theme-text-dim",
};
const SIGNAL_CLASS: Record<SignalStatus, string> = {
  ok: "text-theme-tier-green",
  attention: "text-theme-tier-red",
  stale: "text-theme-tier-yellow",
  never: "text-theme-text-dim",
  "not-applicable": "text-theme-text-dim",
};
const SIGNAL_KIND_LABEL: Record<HealthSignal["kind"], string> = {
  session: "Session",
  "tracker-sync": "Tracker sync",
  "source-scan": "Source scan",
  "profile-snapshot": "Profile snapshot",
};
const SIGN_IN_LABEL: Record<AccountSignInMethod, string> = {
  password: "Password",
  google: "Google",
  apple: "Apple",
  microsoft: "Microsoft",
  github: "GitHub",
  linkedin: "LinkedIn",
  "email-link": "Email link",
  "email-code": "Emailed one-time code",
  sso: "SSO",
  other: "Other",
};

/** The editable shape of one account: every list as text, so the form stays controlled. */
interface Draft {
  id: string;
  platform: string;
  label: string;
  handle: string;
  profileUrl: string;
  editUrl: string;
  programs: { name: string; joined: string; notes: string }[];
  sourceIds: string;
  trackerIds: string;
  tenants: string;
  signInMethod: AccountSignInMethod | "";
  signInNote: string;
  credentialRef: string;
  notes: string;
}

function toDraft(a: AccountConfig): Draft {
  return {
    id: a.id,
    platform: a.platform,
    label: a.label ?? "",
    handle: a.handle ?? "",
    profileUrl: a.profileUrl ?? "",
    editUrl: a.editUrl ?? "",
    programs: (a.programs ?? []).map((p) => ({ name: p.name, joined: p.joined ?? "", notes: p.notes ?? "" })),
    sourceIds: a.sourceIds?.join(", ") ?? "",
    trackerIds: a.trackerIds?.join(", ") ?? "",
    tenants: a.tenants?.join(", ") ?? "",
    signInMethod: a.signIn?.method ?? "",
    signInNote: a.signIn?.note ?? "",
    credentialRef: a.signIn?.credentialRef ?? "",
    notes: a.notes ?? "",
  };
}

const ids = (text: string): string[] | undefined => {
  const list = text.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
};
const opt = (text: string): string | undefined => (text.trim() ? text.trim() : undefined);

/** Back to an AccountConfig, dropping empty fields so the stored entry stays small. Empty linked-id lists mean "use the platform's own". */
export function fromDraft(d: Draft): AccountConfig {
  const account: AccountConfig = { id: d.id.trim(), platform: d.platform.trim() };
  const set = <K extends keyof AccountConfig>(key: K, value: AccountConfig[K] | undefined) => {
    if (value !== undefined) account[key] = value;
  };
  set("label", opt(d.label));
  set("handle", opt(d.handle));
  set("profileUrl", opt(d.profileUrl));
  set("editUrl", opt(d.editUrl));
  const programs = d.programs
    .filter((p) => p.name.trim())
    .map((p) => ({ name: p.name.trim(), ...(opt(p.joined) ? { joined: opt(p.joined) } : {}), ...(opt(p.notes) ? { notes: opt(p.notes) } : {}) }));
  set("programs", programs.length > 0 ? programs : undefined);
  set("sourceIds", ids(d.sourceIds));
  set("trackerIds", ids(d.trackerIds));
  set("tenants", ids(d.tenants)?.map((t) => t.toLowerCase()));
  if (d.signInMethod) {
    account.signIn = { method: d.signInMethod, ...(opt(d.signInNote) ? { note: opt(d.signInNote) } : {}), ...(opt(d.credentialRef) ? { credentialRef: opt(d.credentialRef) } : {}) };
  }
  set("notes", opt(d.notes));
  return account;
}

/** The public profile address: the stored one, else the platform's pattern filled with the handle. */
export function publicProfileUrl(account: AccountConfig, platform: PlatformDescriptor | undefined): string | undefined {
  if (account.profileUrl) return account.profileUrl;
  if (account.handle && platform?.publicProfilePattern) return platform.publicProfilePattern.replace("{handle}", encodeURIComponent(account.handle));
  return undefined;
}

function PageLink({ page }: { page: PlatformPage }) {
  return (
    <li>
      <a href={page.url} target="_blank" rel="noreferrer noopener" className="text-theme-accent hover:underline">
        {page.label}
      </a>
      {!page.confirmed && <span className="ml-1 text-xs text-theme-text-dim">(address not verified)</span>}
    </li>
  );
}

function PlatformPages({ platform }: { platform: PlatformDescriptor | undefined }) {
  if (!platform) return null;
  const groups: [string, readonly PlatformPage[]][] = [
    ["Profile", platform.profilePages],
    ["Programs", platform.programPages],
    ["Notifications", platform.notificationPages],
  ];
  const shown = groups.filter(([, pages]) => pages.length > 0);
  if (shown.length === 0) return null;
  return (
    <div className="mt-2 grid gap-2 text-sm sm:grid-cols-3">
      {shown.map(([title, pages]) => (
        <div key={title}>
          <div className="text-xs font-semibold uppercase tracking-wide text-theme-text-dim">{title}</div>
          <ul className="mt-1 space-y-0.5">{pages.map((p) => <PageLink key={p.url} page={p} />)}</ul>
        </div>
      ))}
    </div>
  );
}

function HealthView({ health }: { health: AccountHealth | undefined }) {
  if (!health) return null;
  return (
    <ul className="mt-2 space-y-0.5 text-sm">
      {health.signals.map((s, i) => (
        <li key={`${s.kind}-${s.subject ?? ""}-${i}`}>
          <span className="text-theme-text-dim">{SIGNAL_KIND_LABEL[s.kind]}{s.subject ? ` (${s.subject})` : ""}: </span>
          <span className={SIGNAL_CLASS[s.status]}>{s.detail}</span>
          {s.at && <span className="ml-1 text-xs text-theme-text-dim">{new Date(s.at).toLocaleString()}</span>}
        </li>
      ))}
    </ul>
  );
}

/**
 * "You read <platform> but keep no account entry for it -- create one?"
 * Shared by the accounts page and the sources editor. Creating saves the
 * suggested entry as is; the owner fills in the rest on the accounts page.
 */
export function AccountOffersBanner({ offers, onCreated }: { offers: readonly AccountOffer[]; onCreated?: () => void }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  if (offers.length === 0) return null;
  const create = (offer: AccountOffer) =>
    startTransition(async () => {
      const result = await saveAccountAction(offer.suggested);
      if (!result.ok) return setError(result.error);
      setError(null);
      onCreated?.();
      router.refresh();
    });
  return (
    <details
      open={offers.length <= 2}
      className="group rounded-md border border-theme-tier-yellow/40 bg-theme-tier-yellow/10 p-3 text-sm text-theme-text"
    >
      <summary className="flex min-h-6 cursor-pointer list-none items-center gap-2 font-medium [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="inline-block transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none">
          ›
        </span>
        {offers.length} board{offers.length === 1 ? "" : "s"} you read from {offers.length === 1 ? "has" : "have"} no account entry
      </summary>
      <ul className="mt-2 space-y-1">
        {offers.map((o) => (
          <li key={o.platform} className="flex flex-wrap items-center gap-2">
            <span>
              No account entry for <strong>{o.label}</strong>
              <span className="text-theme-text-dim">
                {" "}(read by {[...o.sourceIds.map((id) => `source ${id}`), ...o.trackerIds.map((id) => `tracker ${id}`)].join(", ")})
              </span>
            </span>
            <button type="button" className={BUTTON} disabled={isPending} onClick={() => create(o)}>
              Create account entry
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="mt-2 text-theme-tier-red">{error}</p>}
    </details>
  );
}

function AccountForm({
  initial,
  platforms,
  isNew,
  onDone,
}: {
  initial: Draft;
  platforms: readonly PlatformDescriptor[];
  isNew: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [draft, setDraft] = useState<Draft>(initial);
  const [error, setError] = useState<string | null>(null);
  const field = (key: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setDraft({ ...draft, [key]: e.target.value });
  const save = () =>
    startTransition(async () => {
      const result = await saveAccountAction(fromDraft(draft));
      if (!result.ok) return setError(result.error);
      setError(null);
      onDone();
      router.refresh();
    });
  const known = platforms.some((p) => p.id === draft.platform);

  return (
    <div className="mt-3 grid gap-2 rounded-md border border-theme-surface-border p-3 text-sm">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Account id</span>
          <input className={INPUT} value={draft.id} onChange={field("id")} disabled={!isNew} placeholder="linkedin" />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Platform</span>
          <select className={INPUT} value={known ? draft.platform : "__custom"} onChange={(e) => setDraft({ ...draft, platform: e.target.value === "__custom" ? "" : e.target.value })}>
            {platforms.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            <option value="__custom">Another platform…</option>
          </select>
          {!known && <input className={INPUT} value={draft.platform} onChange={field("platform")} placeholder="platform id, e.g. a custom source id" />}
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Label</span>
          <input className={INPUT} value={draft.label} onChange={field("label")} />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Handle</span>
          <input className={INPUT} value={draft.handle} onChange={field("handle")} />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Public profile address</span>
          <input className={INPUT} value={draft.profileUrl} onChange={field("profileUrl")} placeholder="https://" />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Edit address</span>
          <input className={INPUT} value={draft.editUrl} onChange={field("editUrl")} placeholder="https://" />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Linked source ids (comma separated; empty uses the platform's)</span>
          <input className={INPUT} value={draft.sourceIds} onChange={field("sourceIds")} />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Linked tracker ids (comma separated; empty uses the platform's)</span>
          <input className={INPUT} value={draft.trackerIds} onChange={field("trackerIds")} />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Workday tenants (comma separated hosts, such as acme.wd5.myworkdayjobs.com)</span>
          <input className={INPUT} value={draft.tenants} onChange={field("tenants")} />
        </label>
      </div>

      <fieldset className="grid gap-1">
        <legend className="text-theme-text-dim">Programs joined</legend>
        {draft.programs.map((p, i) => {
          const setProgram = (patch: Partial<Draft["programs"][number]>) =>
            setDraft({ ...draft, programs: draft.programs.map((q, j) => (j === i ? { ...q, ...patch } : q)) });
          return (
            <div key={i} className="flex flex-wrap gap-2">
              <input className={INPUT} value={p.name} onChange={(e) => setProgram({ name: e.target.value })} placeholder="Program" />
              <input className={INPUT} value={p.joined} onChange={(e) => setProgram({ joined: e.target.value })} placeholder="Joined (e.g. 2026-03)" />
              <input className={INPUT} value={p.notes} onChange={(e) => setProgram({ notes: e.target.value })} placeholder="Notes" />
              <button type="button" className={BUTTON} onClick={() => setDraft({ ...draft, programs: draft.programs.filter((_, j) => j !== i) })}>
                Remove
              </button>
            </div>
          );
        })}
        <button type="button" className="self-start text-sm text-theme-text-dim hover:underline" onClick={() => setDraft({ ...draft, programs: [...draft.programs, { name: "", joined: "", notes: "" }] })}>
          + Add program
        </button>
      </fieldset>

      <div className="grid gap-2 sm:grid-cols-3">
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Sign-in method</span>
          <select className={INPUT} value={draft.signInMethod} onChange={field("signInMethod")}>
            <option value="">Not recorded</option>
            {ACCOUNT_SIGN_IN_METHODS.map((m) => <option key={m} value={m}>{SIGN_IN_LABEL[m]}</option>)}
          </select>
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Sign-in note (no secrets)</span>
          <input className={INPUT} value={draft.signInNote} onChange={field("signInNote")} placeholder="e.g. work Google account" />
        </label>
        <label className="grid gap-1">
          <span className="text-theme-text-dim">Credential reference</span>
          <input className={INPUT} value={draft.credentialRef} onChange={field("credentialRef")} placeholder="env:VAR_NAME or pantheon:provider=…,kind=…" />
        </label>
      </div>
      <label className="grid gap-1">
        <span className="text-theme-text-dim">Notes</span>
        <textarea className={INPUT} rows={2} value={draft.notes} onChange={field("notes")} />
      </label>

      {error && <p className="text-theme-tier-red">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className={PRIMARY} disabled={isPending} onClick={save}>Save account</button>
        <button type="button" className={BUTTON} disabled={isPending} onClick={onDone}>Cancel</button>
      </div>
    </div>
  );
}

export function AccountsClient({ setup }: { setup: AccountsSetup }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const platformOf = (id: string) => setup.platforms.find((p) => p.id === id);
  const remove = (id: string) =>
    startTransition(async () => {
      if (!window.confirm(`Remove the account entry "${id}"? Only the entry in gigradar's config is removed.`)) return;
      const result = await removeAccountAction(id);
      if (!result.ok) return setError(result.error);
      setError(null);
      router.refresh();
    });
  const blank: Draft = toDraft({ id: "", platform: setup.platforms[0]?.id ?? "" });

  return (
    <div className="mt-4 grid gap-4">
      <p className="text-sm text-theme-text-dim">
        Every board, network and public profile you keep an account on. Health comes from what gigradar already records; nothing here signs in,
        edits a profile or sends a message. A sign-in method is a reference only: store a password as an <code>env:VAR_NAME</code> reference, never the value.
      </p>
      <AccountOffersBanner offers={setup.offers} />
      {setup.invalid.length > 0 && (
        <div className="rounded-md border border-theme-tier-red/40 p-3 text-sm text-theme-tier-red">
          {setup.invalid.map((e) => <p key={e.index}>Entry {e.index + 1} in config.json is not valid: {e.error}</p>)}
        </div>
      )}
      {error && <p className="text-sm text-theme-tier-red">{error}</p>}

      {setup.accounts.length === 0 && <p className="text-sm text-theme-text-dim">No accounts recorded yet.</p>}
      {setup.accounts.map((a) => {
        const platform = platformOf(a.platform);
        const health = setup.health.find((h) => h.accountId === a.id);
        const publicUrl = publicProfileUrl(a, platform);
        return (
          <section key={a.id} className="rounded-lg border border-theme-surface-border bg-theme-surface p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-theme-text">{a.label ?? platform?.label ?? a.platform}</h2>
              <span className="text-xs text-theme-text-dim">{a.id}</span>
              {health && <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${OVERALL_CLASS[health.overall]}`}>{OVERALL_LABEL[health.overall]}</span>}
              <div className="ml-auto flex gap-2">
                <button type="button" className={BUTTON} disabled={isPending} onClick={() => setEditing(editing === a.id ? null : a.id)}>Edit</button>
                <button type="button" className={BUTTON} disabled={isPending} onClick={() => remove(a.id)}>Remove</button>
              </div>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-4 text-sm">
              {publicUrl && <a href={publicUrl} target="_blank" rel="noreferrer noopener" className="text-theme-accent hover:underline">Public profile</a>}
              {a.editUrl && <a href={a.editUrl} target="_blank" rel="noreferrer noopener" className="text-theme-accent hover:underline">Edit profile</a>}
              {a.signIn && (
                <span className="text-theme-text-dim">
                  Sign-in: {SIGN_IN_LABEL[a.signIn.method]}{a.signIn.note ? ` (${a.signIn.note})` : ""}{a.signIn.credentialRef ? ` · ${a.signIn.credentialRef}` : ""}
                </span>
              )}
            </div>
            {a.programs && a.programs.length > 0 && (
              <ul className="mt-2 text-sm text-theme-text">
                {a.programs.map((p, i) => (
                  <li key={`${p.name}-${i}`}>
                    {p.name}{p.joined ? <span className="text-theme-text-dim"> · joined {p.joined}</span> : null}{p.notes ? <span className="text-theme-text-dim"> · {p.notes}</span> : null}
                  </li>
                ))}
              </ul>
            )}
            {a.notes && <p className="mt-2 text-sm text-theme-text-dim">{a.notes}</p>}
            <HealthView health={health} />
            <PlatformPages platform={platform} />
            {editing === a.id && <AccountForm initial={toDraft(a)} platforms={setup.platforms} isNew={false} onDone={() => setEditing(null)} />}
          </section>
        );
      })}

      {editing === "__new" ? (
        <AccountForm initial={blank} platforms={setup.platforms} isNew onDone={() => setEditing(null)} />
      ) : (
        <button type="button" className="self-start text-sm font-medium text-theme-text-dim hover:underline" onClick={() => setEditing("__new")}>
          + Add account
        </button>
      )}
    </div>
  );
}
