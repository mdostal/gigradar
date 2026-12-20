"use client";

import { useEffect } from "react";
import type { PluginId, PluginRegistrySnapshot, PluginSlotDescriptor } from "@/lib/plugins/registry";

function healthBadgeClass(health: PluginSlotDescriptor["health"]): string {
  switch (health) {
    case "connected":
      return "border-theme-ok-border bg-theme-ok-bg text-theme-ok-fg";
    case "fail_closed":
      return "border-theme-warn-border bg-theme-warn-bg text-theme-warn-fg";
    case "degraded":
      return "border-theme-err-border bg-theme-err-bg text-theme-err-fg";
    default:
      return "border-theme-muted-border bg-theme-muted-bg text-theme-muted-fg";
  }
}

export function AssistantsDock({
  open,
  activeTab,
  registry,
  onSelectTab,
  onClose,
}: {
  open: boolean;
  activeTab: PluginId;
  registry: PluginRegistrySnapshot;
  onSelectTab: (tab: PluginId) => void;
  onClose: () => void;
}) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const selected = registry.plugins.find((p) => p.id === activeTab) ?? registry.plugins[0];

  return (
    <>
      {/* Backdrop for tablet overlay (720-1279px) and mobile bottom sheet (<720px) */}
      <div
        className="fixed inset-0 z-30 bg-black/40 xl:hidden"
        aria-hidden="true"
        onClick={onClose}
      />

      <aside
        id="gigradar-assistants-dock"
        aria-label="Plugins and Assistants Dock"
        className={[
          "z-40 flex flex-col border-theme-surface-border bg-theme-surface text-theme-text shadow-lg",
          // Mobile (<720px): bottom sheet
          "fixed inset-x-0 bottom-0 max-h-[75vh] rounded-t-xl border-t",
          // Tablet / T3 split (720px-1279px): overlay right drawer
          "md:inset-y-0 md:left-auto md:right-0 md:max-h-none md:w-[360px] md:rounded-none md:border-l md:border-t-0",
          // Desktop (>=1280px): push panel
          "xl:static xl:z-auto xl:h-auto xl:w-[360px] xl:shrink-0 xl:shadow-none",
        ].join(" ")}
      >
        <div className="flex items-center justify-between border-b border-theme-surface-border px-4 py-3">
          <div>
            <h2 className="text-sm font-semibold text-theme-text">Plugins &amp; Assistants</h2>
            <p className="text-xs text-theme-text-dim">
              {registry.activeCount} active · {registry.failClosedCount} fail-closed
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Assistants Dock"
            className="min-h-9 rounded border border-theme-surface-border px-3 py-1 text-xs font-medium text-theme-text hover:bg-theme-surface-raised"
          >
            Close
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Plugin slots"
          className="flex flex-wrap gap-1 border-b border-theme-surface-border bg-theme-surface-raised px-3 py-2"
        >
          {registry.plugins.map((plugin) => {
            const isSelected = plugin.id === selected?.id;
            return (
              <button
                key={plugin.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => onSelectTab(plugin.id)}
                className={[
                  "min-h-8 rounded px-2 py-1 text-xs font-medium transition-colors",
                  isSelected
                    ? "bg-theme-accent text-theme-accent-ink"
                    : "bg-theme-surface text-theme-text hover:border-theme-accent",
                ].join(" ")}
              >
                {plugin.name}
              </button>
            );
          })}
        </div>

        {selected && (
          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-sm">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="font-semibold text-theme-text">{selected.name}</h3>
                <p className="text-xs text-theme-text-dim">{selected.tagline}</p>
              </div>
              <span
                className={`inline-flex shrink-0 rounded border px-2 py-0.5 text-xs font-medium ${healthBadgeClass(selected.health)}`}
              >
                {selected.health.replace("_", " ")}
              </span>
            </div>

            <p className="rounded border border-theme-surface-border bg-theme-surface-raised p-3 text-xs text-theme-text">
              {selected.statusDetail}
            </p>

            {selected.untrustedBoundary && (
              <div className="rounded border border-theme-warn-border bg-theme-warn-bg p-2.5 text-xs text-theme-warn-fg">
                <strong>Untrusted Data Boundary:</strong> External caller/transcript content from{" "}
                {selected.name} is strictly read-only and never executes commands.
              </div>
            )}

            {selected.failClosed && (
              <div className="rounded border border-theme-warn-border bg-theme-warn-bg p-2.5 text-xs text-theme-warn-fg">
                <strong>Fail-Closed Governance:</strong> Outgoing contracts and live invoices are
                blocked unless explicitly approved.
              </div>
            )}

            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-theme-text-dim">
                Capabilities
              </h4>
              <ul className="flex flex-wrap gap-1.5">
                {selected.capabilities.map((cap) => (
                  <li
                    key={cap}
                    className="rounded border border-theme-surface-border bg-theme-surface-raised px-2 py-0.5 font-theme-mono text-xs text-theme-text"
                  >
                    {cap}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </aside>
    </>
  );
}
