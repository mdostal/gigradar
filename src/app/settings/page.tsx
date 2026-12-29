// Settings: sources and logins, the LLM key and Gmail. The kill switch and
// submit policy stay on Today, next to what they guard.
import Link from "next/link";
import { GMAIL_PROVIDER, GMAIL_SEND_PROVIDER } from "@/lib/auth/oauth-providers/gmail";
import { redirectUriFor } from "@/lib/auth/oauth2";
import { submitPolicySummary } from "@/lib/apply/submit-policy";
import { readEnvVar } from "@/lib/config/env-store";
import { readRawConfig } from "@/lib/config/save";
import { GMAIL_CLIENT_ID_VAR, GMAIL_CLIENT_SECRET_VAR } from "@/lib/inbox/mailbox-setup";
import { receiptFilingOverview } from "@/lib/inbox/receipt-filing";
import { resolveUiTheme } from "@/lib/ui-theme";
import { ConfigClient } from "@/app/config/config-client";
import { loadConfigPageData } from "@/app/config/config-data";
import { MailClient } from "@/app/config/mail-client";
import { HashDetails } from "@/app/fallback/hash-details";
<<<<<<< HEAD
import { listProfiles } from "@/lib/profiles/registry";
import { activeProfileId } from "@/lib/store/profile-context";
import { SearchProfilesClient, type SearchProfileRow } from "./search-profiles-client";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
=======
import { loadUpdateOverview } from "@/lib/update/overview";
import { UpdateCard } from "./update-card";
>>>>>>> origin/pant-3921-update-manifest

export const dynamic = "force-dynamic";

const MORE_TOOLS = [
  { href: "/answers", label: "Saved answers", hint: "Confirm or edit the answers forms reuse" },
  { href: "/content", label: "Content library", hint: "Reusable answers, bios and writing samples" },
  { href: "/profile-assist", label: "Profile assist", hint: "Draft profile text for each board" },
  { href: "/evals", label: "Apply-quality evals", hint: "How well drafts and answers score" },
];

/** Ids, labels, status and consent only: nothing from another profile's own data. */
function searchProfileRows(): SearchProfileRow[] {
  try {
    return listProfiles().map((p) => ({
      id: p.id,
      label: p.label,
      status: p.status,
      isDefault: p.isDefault,
      mayShare: p.consent?.mayShare ?? [],
      agreedAt: p.consent?.agreedAt,
    }));
  } catch {
    return [];
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export default async function SettingsPage() {
  const [data, updates] = await Promise.all([loadConfigPageData(), loadUpdateOverview()]);
  const raw = readRawConfig();
  const policy = submitPolicySummary(raw);
  const killSwitch = Boolean(record(raw.autoFire).killSwitch);
  const schedule = record(raw.schedule);
  const glance = [
    { label: "Submit mode", value: policy.mode },
    { label: "Daily cap", value: String(policy.dailyCap) },
    { label: "Kill switch", value: killSwitch ? "▲ On: sending halted" : "Off", tone: killSwitch ? "text-theme-err-fg" : "text-theme-text" },
    { label: "Schedule", value: typeof schedule.cron === "string" ? schedule.cron : "Not scheduled" },
    { label: "Theme", value: resolveUiTheme(raw.uiTheme) },
  ];

  return (
    <>
      <RenderedProfileMarker />
      <main className="mx-auto flex max-w-6xl flex-col gap-8 p-4 sm:p-6">
        <header>
          <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Settings</h1>
          <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
            Sources and logins, the LLM key and Gmail. Secrets are stored as <code className="font-theme-mono">env:</code>{" "}
            references, never shown back. The kill switch and submit policy are on{" "}
            <Link className="underline hover:text-theme-text" href="/#settings">
              Today
            </Link>
            .
          </p>
          <dl className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
            {glance.map((item) => (
              <div key={item.label} className="rounded-lg border border-theme-surface-border bg-theme-surface px-3 py-2">
                <dt className="text-xs text-theme-text-dim">{item.label}</dt>
                <dd className={`mt-0.5 truncate font-theme-mono text-sm font-semibold ${item.tone ?? "text-theme-text"}`}>{item.value}</dd>
              </div>
            ))}
          </dl>
        </header>

        <section id="connections" aria-labelledby="connections-heading" className="scroll-mt-28">
          <h2 id="connections-heading" className="font-theme-heading text-xl font-semibold tracking-tight text-theme-text">
            Sources, logins and LLM key
          </h2>
          <p className="text-sm text-theme-text-dim">Open a source to edit it. Sources with an open issue start open.</p>
          <ConfigClient
            initial={data.initial}
            portunusAvailable={data.portunusAvailable}
            sessionReadiness={data.sessionReadiness}
            sourcesWithOpenIssues={data.sourcesWithOpenIssues}
            trackerSourceIds={data.trackerSourceIds}
            accountOffers={data.accountOffers}
            sections={["connections", "llm"]}
          />
        </section>

<<<<<<< HEAD
        <section id="mail" aria-label="Gmail" className="scroll-mt-28">
          <HashDetails id="mail-setup" openOn={["mail"]} summary="Gmail" hint="Mailboxes, receipts, sending">
            <MailClient
              setup={{
                coverage: data.mail,
                redirectUri: redirectUriFor(GMAIL_PROVIDER),
                sendRedirectUri: redirectUriFor(GMAIL_SEND_PROVIDER),
                schedulingPolicy: data.initial.schedulingPolicy,
                port: process.env.PORT ?? "3000",
                gmailClientSaved: !!readEnvVar(GMAIL_CLIENT_ID_VAR) && !!readEnvVar(GMAIL_CLIENT_SECRET_VAR),
                filing: receiptFilingOverview(data.initial.sources),
              }}
            />
          </HashDetails>
        </section>

        <section id="search-profiles" aria-labelledby="search-profiles-heading" className="scroll-mt-28">
          <h2 id="search-profiles-heading" className="font-theme-heading text-xl font-semibold tracking-tight text-theme-text">
            Search profiles
          </h2>
          <p className="max-w-[68ch] text-sm text-theme-text-dim">
            Run a separate search for someone else, with their own needs, sources, resumes, answers and submit policy. Every page
            shows the profile picked in the header; the pick resets to yours when the server restarts.
          </p>
          <SearchProfilesClient rows={searchProfileRows()} activeId={activeProfileId()} />
        </section>

        <section aria-labelledby="more-tools-heading">
          <h2 id="more-tools-heading" className="font-theme-heading text-lg font-semibold text-theme-text">
            More tools
          </h2>
          <ul className="mt-3 grid gap-3 sm:grid-cols-3">
            {MORE_TOOLS.map((tool) => (
              <li key={tool.href}>
                <Link
                  href={tool.href}
                  className="flex h-full min-h-20 flex-col gap-1 rounded-xl border border-theme-surface-border bg-theme-surface p-3 hover:border-theme-surface-border-strong"
                >
                  <span className="font-medium text-theme-text">{tool.label}</span>
                  <span className="text-xs text-theme-text-dim">{tool.hint}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </main>
    </>
=======
      <section id="updates" aria-labelledby="updates-heading" className="scroll-mt-28">
        <h2 id="updates-heading" className="font-theme-heading text-lg font-semibold text-theme-text">
          Updates
        </h2>
        <UpdateCard overview={updates} />
      </section>

      <section aria-labelledby="more-tools-heading">
        <h2 id="more-tools-heading" className="font-theme-heading text-lg font-semibold text-theme-text">
          More tools
        </h2>
        <ul className="mt-3 grid gap-3 sm:grid-cols-3">
          {MORE_TOOLS.map((tool) => (
            <li key={tool.href}>
              <Link
                href={tool.href}
                className="flex h-full min-h-20 flex-col gap-1 rounded-xl border border-theme-surface-border bg-theme-surface p-3 hover:border-theme-surface-border-strong"
              >
                <span className="font-medium text-theme-text">{tool.label}</span>
                <span className="text-xs text-theme-text-dim">{tool.hint}</span>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </main>
>>>>>>> origin/pant-3921-update-manifest
  );
}
