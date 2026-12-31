/**
 * "Works well with GigRadar" (PANT-4914): the four partner tools, what each
 * one adds, and the one next step for the state it is in. Pure: the state
 * comes from checkPlugin(), so "Connected" here means the same real check as
 * on Settings → Plugins.
 */
import type { PluginManifestEntry } from "./manifest.js";
import type { PluginState, PluginStatus } from "./manager.js";

export interface Partner {
  id: string;
  /** What it adds for the person, in one sentence. */
  adds: string;
  /** What GigRadar does with it once connected, and what it does not do yet. */
  uses: string;
}

export const PARTNERS: readonly Partner[] = [
  {
    id: "plugin.sosia",
    adds: "Keeps your career record: what you have done, with the proof behind each skill.",
    uses: "GigRadar's own pages do not read through this connection yet. If you set up the sosia command, drafts and resumes keep using that.",
  },
  {
    id: "plugin.funnel.dealframe",
    adds: "Finds the right people to talk to at a company, and drafts a first email.",
    uses: "The outreach command uses it, and asks before it spends anything. It has no page in GigRadar yet.",
  },
  {
    id: "plugin.cardea",
    adds: "Looks after messages, calls and bookings, and tells GigRadar how they went.",
    uses: "For replies and bookings to reach your jobs, Cardea also needs a token from GigRadar. The guide is docs/cardea-events.md.",
  },
  {
    id: "plugin.kuebiko",
    adds: "Teaches you what a gig asks for and you do not have yet, in short lessons.",
    uses: "Lessons are held through Cardea.",
  },
];

export type PartnerLabel = "Not added" | "Needs sign-in" | "Connected" | "Needs attention";

const LABEL: Record<PluginStatus, PartnerLabel> = {
  connected: "Connected",
  "not-installed": "Not added",
  disabled: "Not added",
  "needs-key": "Needs sign-in",
  installed: "Needs attention",
  "version-mismatch": "Needs attention",
  error: "Needs attention",
};

export type Step =
  | { kind: "none" }
  | { kind: "enable" }
  /** A download page. */
  | { kind: "get"; url: string }
  /** One-click connect: the yes is given in the partner. */
  | { kind: "ask" }
  /** Make an account or sign in on the partner's site, then paste its key. */
  | { kind: "sign-up"; url: string }
  | { kind: "key" }
  | { kind: "recheck" }
  /** `suggested` is where it usually runs, for the owner whose tool is running but was not found. */
  | { kind: "command"; command: string; after: string[]; suggested: string | null }
  | { kind: "address"; suggested: string }
  /** GigRadar has no saved settings yet, and an address needs somewhere to go. */
  | { kind: "setup-first" };

export interface PartnerView {
  label: PartnerLabel;
  /** What is left to do, or what was checked. */
  detail: string;
  step: Step;
}

function installStep(plugin: PluginState, after: string[], suggested: string | null = null): Step {
  if (!plugin.pinCommand) return { kind: "recheck" };
  return plugin.pinCommand.startsWith("https://")
    ? { kind: "get", url: plugin.pinCommand }
    : { kind: "command", command: plugin.pinCommand, after, suggested };
}

/** The state in the page's own words, and exactly one next step. `ready` is false before first-run setup has saved anything. */
export function partnerView(plugin: PluginState, entry: PluginManifestEntry, ready: boolean): PartnerView {
  const { name } = plugin;
  const label = LABEL[plugin.status];
  const usual = entry.probe.kind === "http" ? entry.probe.usualUrl : undefined;
  const address = (detail: string): PartnerView => ready
    ? { label, detail, step: { kind: "address", suggested: usual ?? "" } }
    : { label, detail: `${detail} Before that, finish setup: choose what you are looking for and press Save config.`, step: { kind: "setup-first" } };

  switch (plugin.status) {
    case "connected":
      return { label, detail: entry.probe.kind === "http" ? `${name} answered just now${plugin.installed ? `, version ${plugin.installed}` : ""}.` : plugin.detail, step: { kind: "none" } };
    case "disabled":
      return { label, detail: `You switched ${name} off.`, step: { kind: "enable" } };
    case "version-mismatch":
      return {
        label,
        detail: `You have ${name} ${plugin.installed}. GigRadar was tested with ${plugin.pinned}, so parts of it may not work.`,
        step: installStep(plugin, [`Start ${name} again.`, "Come back here and press Check again."]),
      };
    case "not-installed":
      if (entry.probe.kind === "http") {
        return {
          label,
          detail: `Install ${name} on this computer.`,
          step: installStep(plugin, [`Start it with "${entry.probe.versionCli?.command ?? name.toLowerCase()} start".`, `Come back here. If this page still says "Not added", press "It is already running".`], usual ?? null),
        };
      }
      return { label, detail: `Install ${name} and open it. This page finds it while it is open.`, step: installStep(plugin, []) };
    case "installed":
      return entry.probe.kind === "http"
        ? address(`${name} is installed. Start it, then tell GigRadar where it runs. This is the usual address.`)
        : { label, detail: plugin.detail, step: { kind: "recheck" } };
    case "needs-key":
      if (plugin.connect?.offered) return { label, detail: plugin.detail, step: { kind: "ask" } };
      if (plugin.signUp) return { label, detail: `Make a ${name} account or sign in, then paste a key from it here.`, step: { kind: "sign-up", url: plugin.signUp } };
      return { label, detail: `${name} still needs a key.`, step: { kind: "key" } };
    case "error":
      if (plugin.keyRefused) return { label, detail: `${name} did not confirm the saved key. Paste a new one.`, step: { kind: "key" } };
      return entry.probe.kind === "http" ? address(plugin.detail) : { label, detail: plugin.detail, step: { kind: "recheck" } };
  }
}
