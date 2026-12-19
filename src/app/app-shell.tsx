"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { PluginId, PluginRegistrySnapshot } from "@/lib/plugins/registry";
import type { IssuesBadgeInfo } from "./issues-badge";
import { NavHeader } from "./nav-header";
import { NowStrip, type NowStripData } from "./now-strip";
import { AssistantsDock } from "./assistants-dock";
import { KeyboardShortcuts } from "./keyboard-shortcuts";
import { T3_MODE_KEY, T3ModeContext, t3ModeFromParams } from "./t3-mode";

export function AppShell({
  children,
  issuesBadge,
  nowStrip,
  pluginRegistry,
  initialEmbedJanus = false,
}: {
  children: ReactNode;
  issuesBadge: IssuesBadgeInfo | null;
  nowStrip: NowStripData;
  pluginRegistry: PluginRegistrySnapshot;
  initialEmbedJanus?: boolean;
}) {
  const searchParams = useSearchParams();
  // The shared layout survives client navigation through ordinary app links;
  // sessionStorage carries the mode across full loads in the same tab.
  const [startedInT3, setStartedInT3] = useState(() => t3ModeFromParams(searchParams));
  useEffect(() => {
    try {
      if (startedInT3) sessionStorage.setItem(T3_MODE_KEY, "1");
      else if (sessionStorage.getItem(T3_MODE_KEY) === "1") setStartedInT3(true);
    } catch {
      // Storage can be unavailable (privacy settings); the query still works.
    }
  }, [startedInT3]);
  const embedJanus = startedInT3 || initialEmbedJanus || searchParams?.get("embed") === "janus";
  const chromeMinimal = searchParams?.get("chrome") === "minimal";

  const [dockOpen, setDockOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<PluginId>("cardea");

  const handleToggleDock = (tab?: PluginId) => {
    if (tab) {
      setActiveTab(tab);
      setDockOpen(true);
    } else {
      setDockOpen((prev) => !prev);
    }
  };

  return (
    <T3ModeContext.Provider value={startedInT3}>
      <div className="flex min-h-screen flex-col">
        {!embedJanus && <NavHeader issuesBadge={issuesBadge} />}
        {startedInT3 && (
          <nav aria-label="GigRadar" className="flex flex-wrap gap-1 border-b border-theme-surface-border px-3 py-2">
            {[
              ["/", "Today"], ["/apply", "Queue"], ["/t3/drafts", "Drafts"],
              ["/pipeline", "Pipeline"], ["/", "Issues"],
            ].map(([path, label]) => (
              <Link key={label} className="rounded px-3 py-2 text-sm font-medium hover:bg-theme-surface"
                href={`${path}?embed=janus&t3=1${label === "Issues" ? "#needs-you" : ""}`}>
                {label}
              </Link>
            ))}
          </nav>
        )}
        {!startedInT3 && !chromeMinimal && (
          <NowStrip data={nowStrip} dockOpen={dockOpen} onToggleDock={handleToggleDock} />
        )}
        <div className="flex flex-1">
          <div className="min-w-0 flex-1">{children}</div>
          <AssistantsDock
            open={dockOpen}
            activeTab={activeTab}
            registry={pluginRegistry}
            onSelectTab={setActiveTab}
            onClose={() => setDockOpen(false)}
          />
        </div>
        {!embedJanus && <KeyboardShortcuts />}
      </div>
    </T3ModeContext.Provider>
  );
}
