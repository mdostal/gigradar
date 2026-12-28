/**
 * Declarative Plugin & Assistant Registry (PANT-2597 / PANT-2596).
 *
 * Powers the GigRadar Assistants Dock and plugin health tiles without
 * hardcoding user-specific endpoints or credentials in OSS core.
 */
import { peekRawConfig } from "../config/save.js";
import { OutreachApprovalSchema } from "../config/schema.js";
import { approvalOn } from "../outreach/marker.js";
import type { DbOption } from "../store/gigs.js";
import { votumHealth } from "../votum/client.js";

export type PluginId = "cardea" | "recordings" | "mnemosyne" | "votum" | "janus";

export type PluginHealth = "connected" | "degraded" | "unconfigured" | "fail_closed";

export interface PluginSlotDescriptor {
  id: PluginId;
  name: string;
  tagline: string;
  readOnly: boolean;
  failClosed: boolean;
  untrustedBoundary: boolean;
  capabilities: string[];
  health: PluginHealth;
  /** Shown in place of `health`. */
  healthLabel?: string;
  statusDetail: string;
}

export interface PluginRegistrySnapshot {
  plugins: PluginSlotDescriptor[];
  activeCount: number;
  failClosedCount: number;
  checkedAt: string;
}

/** Off, on, lost, or can't be reached: read from the setting and from Votum's own /health (PANT-3743). */
export async function votumStatus(readConfig: () => Record<string, unknown> = peekRawConfig, opts: DbOption = {}):
  Promise<Pick<PluginSlotDescriptor, "health" | "healthLabel" | "statusDetail">> {
  let setting: unknown;
  try {
    setting = readConfig().outreachApproval;
  } catch {
    return { health: "fail_closed", healthLabel: "unknown", statusDetail: "The config can't be read, so it is not known whether Votum is on." };
  }
  const parsed = OutreachApprovalSchema.optional().safeParse(setting);
  if (!parsed.success) return { health: "fail_closed", healthLabel: "not set up", statusDetail: "The outreachApproval setting is not valid. Nothing is sent." };
  try {
    approvalOn({ outreachApproval: parsed.data }, opts);
  } catch (e) {
    return { health: "fail_closed", healthLabel: "needs repair", statusDetail: (e as Error).message };
  }
  if (!parsed.data?.enabled) return { health: "unconfigured", healthLabel: "off", statusDetail: "Off. Replies follow the reply policy, and Votum is not asked." };
  const health = await votumHealth(parsed.data.socket);
  return health.ok
    ? { health: "connected", healthLabel: "on", statusDetail: "On, and Votum answers. Outreach goes out only after the owner approved that text with a passkey." }
    : { health: "fail_closed", healthLabel: "can't be reached", statusDetail: `On, but nothing is sent. ${health.why}` };
}

export async function getPluginRegistrySnapshot(env: Record<string, string | undefined> = process.env,
  readConfig?: () => Record<string, unknown>): Promise<PluginRegistrySnapshot> {
  const cardeaUrl = env.CARDEA_API_URL?.trim();
  const mnemosyneUrl = env.MNEMOSYNE_URL?.trim();
  const votum = await votumStatus(readConfig);
  const hasCircleback = Boolean(env.CIRCLEBACK_API_KEY?.trim() || env.CIRCLEBACK_WEBHOOK_SECRET?.trim());
  const hasFathom = Boolean(env.FATHOM_API_KEY?.trim());
  const hasLoom = Boolean(env.LOOM_API_KEY?.trim());
  const recordingProviders = [
    hasCircleback ? "Circleback" : null,
    hasFathom ? "Fathom" : null,
    hasLoom ? "Loom" : null,
  ].filter(Boolean) as string[];

  const janusEmbedded = env.PANTHEON_JANUS_ENABLED === "1" || Boolean(env.JANUS_SHELL_URL?.trim());

  const plugins: PluginSlotDescriptor[] = [
    {
      id: "cardea",
      name: "Cardea",
      tagline: "AI Receptionist, Pre-Call Dossiers & Front-Desk Vetting",
      readOnly: true,
      failClosed: false,
      untrustedBoundary: true,
      capabilities: ["pre_call_dossier", "openers_cheatsheet", "front_desk_vetting"],
      health: cardeaUrl ? "connected" : "unconfigured",
      statusDetail: cardeaUrl
        ? "Read-only dossier & vetting feed active (untrusted external text isolated)."
        : "Standalone mode — set CARDEA_API_URL to enable live pre-call dossiers.",
    },
    {
      id: "recordings",
      name: "Recording Sync",
      tagline: "Multi-platform call & screen recordings (Circleback, Fathom, Loom)",
      readOnly: true,
      failClosed: false,
      untrustedBoundary: true,
      capabilities: ["circleback", "fathom", "loom", "engagement_time_link"],
      health: recordingProviders.length > 0 ? "connected" : "unconfigured",
      statusDetail:
        recordingProviders.length > 0
          ? `Configured adapters: ${recordingProviders.join(", ")}.`
          : "No recording adapter keys configured yet (Circleback / Fathom / Loom).",
    },
    {
      id: "mnemosyne",
      name: "Mnemosyne & Rolodex",
      tagline: "Shared episodic memory & contact graph",
      readOnly: true,
      failClosed: false,
      untrustedBoundary: false,
      capabilities: ["episodic_memory", "contact_graph", "engagement_context"],
      health: mnemosyneUrl ? "connected" : "unconfigured",
      statusDetail: mnemosyneUrl
        ? "Connected to Mnemosyne episodic memory service."
        : "Using local SQLite memory — set MNEMOSYNE_URL for shared Pantheon memory.",
    },
    {
      id: "votum",
      name: "Votum",
      tagline: "The owner's passkey approval for outreach",
      readOnly: false,
      failClosed: true,
      untrustedBoundary: false,
      capabilities: ["outreach_gate"],
      ...votum,
    },
    {
      id: "janus",
      name: "Janus Shell & T3",
      tagline: "Chrome-free Pantheon embed & T3 Code shadow-focus workbench",
      readOnly: true,
      failClosed: false,
      untrustedBoundary: false,
      capabilities: ["chrome_free_embed", "t3_mcp_apps", "t3_shadow_focus"],
      health: janusEmbedded ? "connected" : "connected",
      statusDetail: "Ready for ?embed=janus chrome-free mode and T3 Code MCP Apps.",
    },
  ];

  return {
    plugins,
    activeCount: plugins.filter((p) => p.health === "connected").length,
    failClosedCount: plugins.filter((p) => p.health === "fail_closed").length,
    checkedAt: new Date().toISOString(),
  };
}
