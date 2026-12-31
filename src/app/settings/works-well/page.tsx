// Settings → Works well with GigRadar (PANT-4914): the four partner tools in
// plain words, each with its state and one next step. The checks and the
// controls are those of Settings → Plugins; versions and switches stay there.
import Link from "next/link";
import { RenderedProfileMarker } from "@/app/rendered-profile-marker";
import { peekRawConfig } from "@/lib/config/save";
import { openAsk } from "@/lib/plugins/connect";
import { checkPlugin, type PluginState } from "@/lib/plugins/manager";
import { pluginManifest } from "@/lib/plugins/manifest";
import { PARTNERS, partnerView, type Partner, type PartnerLabel, type PartnerView } from "@/lib/plugins/works-well";
import { practiceSetup } from "@/lib/practice/setup";
import { CheckAgainButton, PartnerConnect, PartnerKeyForm } from "../plugins/plugins-client";
import { PRIMARY } from "../plugins/styles";
import { AddressStep, CommandStep, EnableStep, LookAgainOnReturn, RecheckStep, SignUpStep } from "./works-well-client";

export const dynamic = "force-dynamic";

const TONE: Record<PartnerLabel, string> = {
  Connected: "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg",
  "Needs sign-in": "border-theme-info-border bg-theme-info-bg text-theme-info-fg",
  "Needs attention": "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg",
  "Not added": "border-theme-surface-border text-theme-text-dim",
};

function readConfig(): Record<string, unknown> {
  try {
    return peekRawConfig();
  } catch {
    return {};
  }
}

function NextStep({ plugin, view }: { plugin: PluginState; view: PartnerView }) {
  const { id, name } = plugin;
  const { step } = view;
  // A request that is still open keeps its waiting line, whatever the check said in between.
  if (step.kind === "ask" || (plugin.connect && !plugin.connect.held && openAsk(id) !== null)) {
    return <PartnerConnect id={id} name={name} where={plugin.connect?.where ?? ""} offered held={false} asking={openAsk(id) !== null} />;
  }
  switch (step.kind) {
    case "enable": return <EnableStep id={id} name={name} />;
    case "get": return <a className={`${PRIMARY} w-fit`} href={step.url} target="_blank" rel="noreferrer">Get {name}</a>;
    case "sign-up": return <SignUpStep id={id} name={name} url={step.url} help={plugin.key?.help ?? ""} />;
    case "key": return <PartnerKeyForm id={id} name={name} help={plugin.key?.help ?? ""} saved={plugin.key?.saved ?? false} primary />;
    case "recheck": return <RecheckStep name={name} />;
    case "command": return <CommandStep id={id} name={name} command={step.command} after={step.after} suggested={step.suggested} />;
    case "address": return <AddressStep id={id} name={name} suggested={step.suggested} />;
    case "setup-first": return <Link className={`${PRIMARY} w-fit`} href="/settings#connections">Finish setup</Link>;
    case "none": return null;
  }
}

function PartnerCard({ partner, plugin, view, uses }: { partner: Partner; plugin: PluginState; view: PartnerView; uses: string }) {
  return (
    <li data-partner={partner.id} data-state={view.label} className="flex min-w-0 flex-col gap-3 rounded-xl border border-theme-surface-border bg-theme-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-theme-heading text-lg font-semibold text-theme-text">{plugin.name}</h2>
        <span className={`rounded-full border px-2 py-0.5 text-xs font-medium transition-colors ${TONE[view.label]}`}>{view.label}</span>
      </div>
      <p className="text-sm text-theme-text">{partner.adds}</p>
      <p className="break-words text-sm text-theme-text-dim">{view.detail}</p>
      <NextStep plugin={plugin} view={view} />
      {view.label === "Connected" && <p className="text-sm text-theme-text-dim">{uses}</p>}
      <Link className="mt-auto w-fit pt-1 text-sm text-theme-text-dim underline hover:text-theme-text" href={`/settings/plugins#${partner.id}`}>
        {view.label === "Connected" ? "Manage" : "More options"}<span className="sr-only"> for {plugin.name}</span>
      </Link>
    </li>
  );
}

export default async function WorksWellPage() {
  const raw = readConfig();
  const ready = Object.keys(raw).length > 0;
  const manifest = pluginManifest();
  const cards = await Promise.all(PARTNERS.flatMap((partner) => {
    const entry = manifest.plugins.find((p) => p.id === partner.id);
    return entry ? [checkPlugin(entry, raw).then((plugin) => ({ partner, plugin, view: partnerView(plugin, entry, ready) }))] : [];
  }));
  const lessons = practiceSetup();
  const connected = cards.filter((card) => card.view.label === "Connected").length;

  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-6 p-4 sm:p-6">
      <RenderedProfileMarker />
      {connected < cards.length && <LookAgainOnReturn />}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-sm text-theme-text-dim">
            <Link className="underline hover:text-theme-text" href="/settings">Settings</Link> / Works well with GigRadar
          </p>
          <h1 className="font-theme-heading text-2xl font-bold tracking-tight text-theme-text">Works well with GigRadar</h1>
          <p className="mt-1 max-w-[68ch] text-sm text-theme-text-dim">
            Four tools you can add. GigRadar works fully without them, and a tool that stops working never holds up a scan or an application.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm text-theme-text-dim">{connected} of {cards.length} connected</span>
          <CheckAgainButton />
        </div>
      </header>
      <ul className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {cards.map(({ partner, plugin, view }) => (
          <PartnerCard key={partner.id} partner={partner} plugin={plugin} view={view}
            uses={partner.id === "plugin.kuebiko" && !lessons.ok ? `${partner.uses} Not ready for lessons yet: ${lessons.reason}` : partner.uses} />
        ))}
      </ul>
    </main>
  );
}
