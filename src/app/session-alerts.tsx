import { inspectSession } from "@/lib/auth/session-readiness";
import { SourceConfigSchema } from "@/lib/config/schema";
import { readRawConfig } from "@/lib/config/save";
import { resolveLoginUrl, SOURCES_OFFERING_GOOGLE_SSO } from "@/lib/sources/origins";

const WARNING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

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
  const link = new URL("https://app.t3.codes/new");
  link.searchParams.set("repo", "mdostal/gigradar");
  link.searchParams.set("prompt", `Open this sign-in page in the T3 browser pane and let me take control: ${loginUrl}`);
  return link.href;
}

export async function SessionAlerts() {
  const { sources } = readRawConfig();
  if (!Array.isArray(sources)) return null;

  const now = Date.now();
  const items = [];
  for (const rawSource of sources) {
    const result = SourceConfigSchema.safeParse(rawSource);
    if (!result.success || !result.data.enabled) continue;
    const source = result.data;
    const { readiness, cookieExpiry, vaultExpiry } = await inspectSession(source);
    const expiry = Math.min(cookieExpiry ?? Infinity, vaultExpiry ?? Infinity);
    const needsLogin = readiness === "needs-login" || expiry <= now;
    if (!needsLogin && expiry > now + WARNING_WINDOW_MS) continue;
    const status = needsLogin ? "Sign in needed" : "Saved session expires within 7 days";
    const loginUrl = httpsLoginUrl(resolveLoginUrl(source.id, source));
    items.push(
      <li key={source.id} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span>{source.id} · {status}</span>
        {loginUrl && <a className="underline" href={t3SignInLink(loginUrl)}>Open sign-in draft in T3</a>}
        {loginUrl && SOURCES_OFFERING_GOOGLE_SSO.includes(source.id) && (
          <a className="underline" href={loginUrl} target="_blank" rel="noreferrer">Sign in with Google in your browser</a>
        )}
        <a className="underline" href="/config/sources">Manage connection</a>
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
