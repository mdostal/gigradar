// Settings → Plugins (PANT-3931): every companion tool GigRadar can use,
// whether it is installed, at which version, whether that version is inside
// the range GigRadar was tested with, and how to set it up. GigRadar works
// with every plugin off; this page only adds to it.
import { portunusHealth } from "@/lib/config/load";
import { PORTUNUS_REF } from "@/lib/config/secret-fields";
import Link from "next/link";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { peekRawConfig } from "@/lib/config/save";
import { openAsk } from "@/lib/plugins/connect";
import { checkPlugins, type PluginState, type PluginStatus } from "@/lib/plugins/manager";
import { sessionPlacements } from "@/lib/plugins/portunus";
import { CheckAgainButton, PartnerConnect, PartnerKeyForm, PluginControls, SessionMoveButton } from "./plugins-client";

export const dynamic = "force-dynamic";

const STATUS: Record<PluginStatus, { label: string; tone: string }> = {
  connected: { label: "Connected", tone: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg" },
  installed: { label: "Installed, not answering", tone: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg" },
  "needs-key": { label: "Needs a key", tone: "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg" },
  "not-installed": { label: "Not installed", tone: "border-theme-surface-border text-theme-text-dim" },
  "version-mismatch": { label: "▲ Version mismatch", tone: "border-theme-err-border bg-theme-err-bg text-theme-err-fg" },
  error: { label: "▲ Error", tone: "border-theme-err-border bg-theme-err-bg text-theme-err-fg" },
  disabled: { label: "Off", tone: "border-theme-surface-border text-theme-text-dim" },
};

function readConfig(): Record<string, unknown> {
  try {
    return peekRawConfig();
  } catch {
    return {};
  }
}

function Badge({ className, children }: { className: string; children: React.ReactNode }) {
  return <span className={`rounded-full border px-2 py-0.5 text-xs font-medium ${className}`}>{children}</span>;
}

function configuredUrl(raw: Record<string, unknown>, id: string): string {
  const plugins = raw.plugins as Record<string, { url?: unknown }> | undefined;
  const url = plugins?.[id]?.url;
  return typeof url === "string" ? url : "";
}

function PluginCard({ plugin, raw }: { plugin: PluginState; raw: Record<string, unknown> }) {
  const status = STATUS[plugin.status];
  const loud = plugin.status === "version-mismatch";
  // A partner that comes as a download has a page, not a command.
  const download = plugin.pinCommand?.startsWith("https://") ? plugin.pinCommand : null;
  const keyForm = (key: NonNullable<PluginState["key"]>) => <PartnerKeyForm id={plugin.id} name={plugin.name} help={key.help} saved={key.saved} />;
  // A saved key that works needs no second way in; one that stopped working can be replaced with one click.
  const oneClick = plugin.enabled && plugin.connect !== null && !(plugin.key?.saved && plugin.status === "connected");
  return (
    <li
      id={plugin.id}
      data-plugin={plugin.id}
      data-status={plugin.status}
      className={`flex scroll-mt-24 flex-col gap-3 rounded-xl border bg-theme-surface p-4 ${loud ? "border-theme-err-border" : "border-theme-surface-border"}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-theme-heading text-lg font-semibold text-theme-text">
            {plugin.homepage ? <a className="hover:underline" href={plugin.homepage} target="_blank" rel="noreferrer">{plugin.name}</a> : plugin.name}
          </h2>
          <p className="text-sm text-theme-text-dim">{plugin.role}</p>
          <p className="mt-1 font-theme-mono text-xs text-theme-text-dim">{plugin.id}</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {plugin.priority && <Badge className="border-theme-info-border bg-theme-info-bg text-theme-info-fg">{plugin.priority}</Badge>}
          <Badge className={plugin.origin === "official" ? "border-theme-info-border text-theme-info-fg" : "border-theme-surface-border text-theme-text-dim"}>
            {plugin.origin === "official" ? "Official" : "Community"}
          </Badge>
          <Badge className={status.tone}>{plugin.status === "needs-key" && plugin.connect?.offered ? "Not connected" : status.label}</Badge>
        </div>
      </div>

      {!plugin.hosted && <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <div>
          <dt className="text-xs text-theme-text-dim">Pinned</dt>
          <dd className="font-theme-mono text-theme-text">{plugin.pinned ?? "n/a"}</dd>
        </div>
        <div>
          <dt className="text-xs text-theme-text-dim">Installed</dt>
          <dd className={`font-theme-mono ${loud ? "font-semibold text-theme-err-fg" : "text-theme-text"}`}>{plugin.installed ?? "none found"}</dd>
        </div>
        <div>
          <dt className="text-xs text-theme-text-dim">Works with</dt>
          <dd className="font-theme-mono text-theme-text">{plugin.compatible ?? "any"}</dd>
        </div>
        <div>
          <dt className="text-xs text-theme-text-dim">Address checked</dt>
          <dd className="truncate font-theme-mono text-theme-text">{plugin.endpoint ?? "n/a"}</dd>
        </div>
      </dl>}

      <p className={`text-sm ${loud || plugin.status === "error" ? "font-medium text-theme-err-fg" : "text-theme-text"}`}>{plugin.detail}</p>

      {download && plugin.enabled && (plugin.status === "not-installed" || loud) && (
        <p className="text-sm">
          <a className="font-medium text-theme-info-fg underline" href={download} target="_blank" rel="noreferrer">
            Get {plugin.name} {plugin.pinned}
          </a>
        </p>
      )}

      {plugin.signUp && plugin.enabled && !plugin.key?.saved && (
        <p className="text-sm">
          <a className="font-medium text-theme-info-fg underline" href={plugin.signUp} target="_blank" rel="noreferrer">
            Create a {plugin.name} account
          </a>{" "}
          <span className="text-theme-text-dim">or sign in if you have one.</span>
        </p>
      )}

      {oneClick && plugin.connect && (
        <PartnerConnect id={plugin.id} name={plugin.name} where={plugin.connect.where} offered={plugin.connect.offered} held={plugin.connect.held} asking={openAsk(plugin.id) !== null} />
      )}

      {plugin.key && plugin.enabled && !plugin.connect?.held && (plugin.connect?.offered && !plugin.key.saved ? (
        <details className="text-sm text-theme-text">
          <summary className="cursor-pointer text-theme-text-dim">Use a key instead</summary>
          <div className="mt-2">{keyForm(plugin.key)}</div>
        </details>
      ) : keyForm(plugin.key))}

      {plugin.pinCommand && !download && plugin.enabled && plugin.status !== "connected" && (
        <div>
          <p className="text-xs text-theme-text-dim">{loud ? "Install the pinned version:" : "Install command (pinned version):"}</p>
          <pre className="mt-1 overflow-x-auto rounded-md border border-theme-surface-border bg-theme-surface-raised p-2 font-theme-mono text-xs text-theme-text">
            <code>{plugin.pinCommand}</code>
          </pre>
        </div>
      )}

      {plugin.enabled && plugin.status !== "connected" && (
        <details className="text-sm text-theme-text">
          <summary className="cursor-pointer text-theme-text-dim">Setup steps</summary>
          <ol className="mt-2 list-decimal space-y-1 pl-5">
            {plugin.setup.map((step) => <li key={step}>{step}</li>)}
          </ol>
        </details>
      )}

      <PluginControls
        id={plugin.id}
        name={plugin.name}
        enabled={plugin.enabled}
        url={configuredUrl(raw, plugin.id)}
        hasAddress={plugin.key !== null || plugin.endpoint !== null || configuredUrl(raw, plugin.id) !== ""}
      />
    </li>
  );
}

export default async function PluginsPage() {
  const raw = readConfig();
  const overview = await checkPlugins({ readConfig: () => raw });
  const portunus = overview.plugins.find((p) => p.id === "plugin.portunus");
  const credentials = (Array.isArray(raw.sources) ? raw.sources : []).flatMap(source => {
    if (typeof source?.id !== "string" || !source.settings) return [];
    return Object.entries(source.settings).flatMap(([key, ref]) => {
      if (typeof ref !== "string" || !ref.startsWith("portunus:")) return [];
      const health = portunusHealth(key, ref, portunus?.enabled === true);
      return [{ field: `${source.id}.settings.${key}`, ref: PORTUNUS_REF.test(ref) ? ref : "Invalid reference", health }];
    });
  });
  const placements = sessionPlacements(raw);
  // Sessions move in only while Portunus is connected inside its tested range; a mismatch says why.
  const portunusReady = portunus?.enabled === true && portunus.status === "connected";
  const portunusMismatch = portunus?.enabled === true && portunus.status === "version-mismatch";
  const showSessions = placements.length > 0 && (portunusReady || portunusMismatch || placements.some((p) => p.backend === "portunus"));
  const attention = overview.plugins.filter((p) => p.status === "version-mismatch" || p.status === "error").length;

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-6 p-4 sm:p-6">
      <RenderedProfileMarker />
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-theme-text-dim">
            <Link className="underline hover:text-theme-text" href="/settings">Settings</Link> / Plugins
          </p>
          <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Plugins</h1>
          <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
            Companion tools GigRadar can use. Each one is optional: with all of them off, GigRadar works on its own. Versions are checked
            against <code className="font-theme-mono">plugins.manifest.json</code>. The four partner tools also have{" "}
            <Link className="underline hover:text-theme-text" href="/settings/works-well">a simpler page</Link>.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs text-theme-text-dim">Checked {new Date(overview.checkedAt).toLocaleTimeString()}</span>
          <CheckAgainButton />
        </div>
      </header>

      {attention > 0 && (
        <p role="alert" className="rounded-xl border border-theme-err-border bg-theme-err-bg p-3 text-sm font-medium text-theme-err-fg">
          ▲ {attention} {attention === 1 ? "plugin needs" : "plugins need"} attention. The card below says how to fix it.
        </p>
      )}

      {credentials.length > 0 && (
        <section aria-labelledby="portunus-credentials" className="rounded-xl border border-theme-surface-border bg-theme-surface p-4">
          <h2 id="portunus-credentials" className="font-theme-heading text-lg font-semibold text-theme-text">Portunus credentials</h2>
          <p className="text-sm text-theme-text-dim">Checks access policy only. Portunus audits each check. Values stay hidden.</p>
          <ul className="mt-3 space-y-2 text-sm">
            {credentials.map(({ field, ref, health }) => (
              <li key={field} className="flex flex-wrap justify-between gap-2 break-all">
                <code>{field} · {ref}</code>
                <span className={health === "Access allowed" ? "text-theme-ok-fg" : "text-theme-err-fg"}>{health}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {showSessions && (
        <section aria-labelledby="portunus-sessions" className="rounded-xl border border-theme-surface-border bg-theme-surface p-4">
          <h2 id="portunus-sessions" className="font-theme-heading text-lg font-semibold text-theme-text">Sign-in sessions and Portunus</h2>
          <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
            Move a source&apos;s saved sign-in into Portunus&apos;s encrypted vault. The session is copied, read back and checked before the
            source switches over; the local copy stays, so moving back needs no new sign-in. No <code className="font-theme-mono">.env</code>{" "}
            edit needed.
          </p>
          <ul className="mt-3 divide-y divide-theme-surface-border">
            {placements.map((p) => (
              <li key={p.sourceId} data-session-source={p.sourceId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="text-sm text-theme-text">
                  <span className="font-medium">{p.sourceId}</span>{" "}
                  <span className="text-theme-text-dim">
                    {p.backend === "portunus" ? (p.implicit ? "in Portunus (found there by the keepalive)" : "in Portunus") : p.backend === "local" ? "in the local vault" : p.backend === "pantheon" ? "in the Pantheon vault" : "unrecognised backend"}
                  </span>
                </span>
                {p.backend === "local" && portunusReady && <SessionMoveButton sourceId={p.sourceId} to="portunus" />}
                {p.backend === "portunus" && <SessionMoveButton sourceId={p.sourceId} to="local" />}
              </li>
            ))}
          </ul>
          {portunusMismatch && (
            <p className="mt-2 text-sm font-medium text-theme-err-fg">
              Install the pinned Portunus version (command on its card below) to move sessions into it.
            </p>
          )}
        </section>
      )}

      <ul className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {overview.plugins.map((plugin) => <PluginCard key={plugin.id} plugin={plugin} raw={raw} />)}
      </ul>
    </main>
  );
}
