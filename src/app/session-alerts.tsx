import { pageSessionInspection } from "./config/readiness-cache";
import { SourceConfigSchema } from "@/lib/config/schema";
import { readRawConfig } from "@/lib/config/save";
import { t3PromptLink } from "@/lib/t3/prompt-link";
import { resolveLoginUrl, SOURCES_OFFERING_GOOGLE_SSO } from "@/lib/sources/origins";

import { sessionAlerts, expiryStatus, sessionWarningDays } from "@/lib/store/session-health";
import { CaptureLoginAction } from "./issues/issues-client";

function httpsLoginUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
}

function t3SignInLink(loginUrl: string): string {
  return t3PromptLink(`Open this sign-in page in the T3 browser pane and let me take control: ${loginUrl}`);
}

export async function SessionAlerts() {
  const { sources } = readRawConfig();
  const alerts = sessionAlerts();
  const items = alerts.map(({ sourceId, status, checkedAt }) => (
    <li key={sourceId} id={`session-${sourceId}`} className="flex scroll-mt-28 flex-wrap items-baseline gap-4">
      <span>{sourceId} · {status === "challenge" ? "Verification needed" : `Session ${status}`}</span>
      <time dateTime={checkedAt}>Checked {checkedAt}</time>
      <CaptureLoginAction sourceId={sourceId} />
    </li>
  ));

  const now = Date.now();

  for (const rawSource of Array.isArray(sources) ? sources : []) {
    const result = SourceConfigSchema.safeParse(rawSource);
    if (!result.success || !result.data.enabled) continue;
    const source = result.data;
    if (alerts.some(alert => alert.sourceId === source.id)) continue;
    const { readiness, cookieExpiry, vaultExpiry } = await pageSessionInspection(source);
    const expiry = expiryStatus(source, { cookieExpiry, vaultExpiry }, now);
    const needsLogin = readiness === "needs-login" || expiry === "expired";
    if (!needsLogin && expiry === "live") continue;
    const status = needsLogin ? "Sign in needed" : `Saved session expires within ${sessionWarningDays(source)} days`;
    const loginUrl = httpsLoginUrl(resolveLoginUrl(source.id, source));
    items.push(
      <li key={source.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span>{source.id} · {status}</span>
        {loginUrl && <CaptureLoginAction sourceId={source.id} />}
        {loginUrl && <a className="underline" href={t3SignInLink(loginUrl)}>Open sign-in draft in T3</a>}
        {loginUrl && SOURCES_OFFERING_GOOGLE_SSO.includes(source.id) && (
          <a className="underline" href={loginUrl} target="_blank" rel="noreferrer">Sign in with Google in your browser</a>
        )}
        <a className="underline" href="/settings#connections">Manage connection</a>
      </li>,
    );
  }

  if (!items.length) return null;
  return (
    <section aria-label="Saved source sessions" className="mb-5 rounded-lg border p-4 text-sm">
      <ul className="space-y-2">{items}</ul>
    </section>
  );
}
