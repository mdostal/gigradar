/**
 * Declarative Plugin & Assistant Registry (PANT-2597 / PANT-2596).
 *
 * Powers the GigRadar Assistants Dock and plugin health tiles without
 * hardcoding user-specific endpoints or credentials in OSS core.
 */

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
  statusDetail: string;
}

export interface PluginRegistrySnapshot {
  plugins: PluginSlotDescriptor[];
  activeCount: number;
  failClosedCount: number;
  checkedAt: string;
}

export function getPluginRegistrySnapshot(env: Record<string, string | undefined> = process.env): PluginRegistrySnapshot {
  const cardeaUrl = env.CARDEA_API_URL?.trim();
  const mnemosyneUrl = env.MNEMOSYNE_URL?.trim();
  const votumUrl = env.VOTUM_API_URL?.trim() || env.CONSUS_API_URL?.trim();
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
      name: "Votum / Consus",
      tagline: "Human-in-the-loop approval gate for contracts, emails & invoices",
      readOnly: false,
      failClosed: true,
      untrustedBoundary: false,
      capabilities: ["contract_esign_gate", "invoice_send_gate", "outreach_gate"],
      health: votumUrl ? "connected" : "fail_closed",
      statusDetail: votumUrl
        ? "Connected — high-stakes sends require explicit Votum/Consus approval."
        : "Fail-closed local guard active: e-sign & live invoice sends require explicit local approval.",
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
