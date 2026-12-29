"use client";

import type { ReactNode } from "react";
import { useState } from "react";
import { useSearchParams } from "next/navigation";
import type { PluginId, PluginRegistrySnapshot } from "@/lib/plugins/registry";
import type { IssuesBadgeInfo } from "./issues-badge";
import { NavHeader } from "./nav-header";
import type { SearchProfileNav } from "./search-profile-switcher";
import { NowStrip, type NowStripData } from "./now-strip";
import { AssistantsDock } from "./assistants-dock";
import { KeyboardShortcuts } from "./keyboard-shortcuts";

export function AppShell({
  children,
  issuesBadge,
  searchProfiles = null,
  nowStrip,
  pluginRegistry,
  initialEmbedJanus = false,
}: {
  children: ReactNode;
  issuesBadge: IssuesBadgeInfo | null;
  searchProfiles?: SearchProfileNav | null;
  nowStrip: NowStripData;
  pluginRegistry: PluginRegistrySnapshot;
  initialEmbedJanus?: boolean;
}) {
  const searchParams = useSearchParams();
  const embedJanus = initialEmbedJanus || searchParams?.get("embed") === "janus";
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
    <div className="flex min-h-screen flex-col">
      {!embedJanus && <NavHeader issuesBadge={issuesBadge} searchProfiles={searchProfiles} />}
      {!chromeMinimal && (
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
  );
}
