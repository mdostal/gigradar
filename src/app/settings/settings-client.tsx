"use client";

import { useState } from "react";
import Link from "next/link";

type SettingsTab = "connections" | "sources" | "submit-policy" | "schedule" | "appearance";

export interface SettingsSummary {
  uiTheme: string;
  submitMode: string;
  dailyCap: number;
  dryRun: boolean;
  killSwitch: boolean;
  scheduleCron: string;
  timezone: string;
  sourceIds: string[];
  hasConfig: boolean;
}

export function SettingsClient({ summary }: { summary: SettingsSummary }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>("connections");

  const tabs: { id: SettingsTab; label: string }[] = [
    { id: "connections", label: "Connections" },
    { id: "sources", label: "Sources" },
    { id: "submit-policy", label: "Submit Policy & Kill Switch" },
    { id: "schedule", label: "Schedule & Automation" },
    { id: "appearance", label: "Appearance & Keys" },
  ];

  return (
    <main className="mx-auto max-w-[88rem] space-y-6 px-4 py-6">
      <div>
        <h1 className="text-xl font-semibold text-theme-text">Settings &amp; Connections</h1>
        <p className="text-sm text-theme-text-dim">
          All configuration sections organized cleanly off Today. Secrets remain{" "}
          <code className="font-theme-mono text-theme-text">env:</code> references only.
        </p>
      </div>

      <div
        role="tablist"
        aria-label="Settings sections"
        className="flex flex-wrap gap-1.5 border-b border-theme-surface-border pb-3"
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            onClick={() => setActiveTab(tab.id)}
            className={[
              "rounded px-3 py-1.5 text-xs font-medium transition-colors",
              activeTab === tab.id
                ? "bg-theme-accent text-theme-accent-ink"
                : "border border-theme-surface-border bg-theme-surface text-theme-text hover:bg-theme-surface-raised",
            ].join(" ")}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <section className="rounded-lg border border-theme-surface-border bg-theme-surface p-5 text-sm">
        {activeTab === "connections" && (
          <div className="space-y-3">
            <h2 className="font-semibold text-theme-text">Connections &amp; Local Host Actions</h2>
            <p className="text-xs text-theme-text-dim">
              Capture Login, Gmail OAuth, and Google Capture run locally on the host machine.
            </p>
            <div className="flex flex-wrap gap-2">
              <Link
                href="/#connections"
                className="rounded border border-theme-surface-border bg-theme-surface-raised px-3 py-1.5 text-xs font-medium text-theme-text hover:border-theme-accent"
              >
                Open Host Connections Panel
              </Link>
            </div>
          </div>
        )}

        {activeTab === "sources" && (
          <div className="space-y-3">
            <h2 className="font-semibold text-theme-text">
              Configured Sources ({summary.sourceIds.length})
            </h2>
            {summary.sourceIds.length === 0 ? (
              <p className="text-xs text-theme-text-dim">No sources configured yet.</p>
            ) : (
              <ul className="flex flex-wrap gap-2">
                {summary.sourceIds.map((id) => (
                  <li
                    key={id}
                    className="rounded border border-theme-surface-border bg-theme-surface-raised px-2.5 py-1 font-theme-mono text-xs text-theme-text"
                  >
                    {id}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeTab === "submit-policy" && (
          <div className="space-y-3">
            <h2 className="font-semibold text-theme-text">Submit Policy &amp; Kill Switch</h2>
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded border border-theme-surface-border bg-theme-surface-raised p-3">
                <dt className="text-xs text-theme-text-dim">Default mode</dt>
                <dd className="mt-1 font-theme-mono text-sm font-semibold text-theme-text">
                  {summary.submitMode}
                </dd>
              </div>
              <div className="rounded border border-theme-surface-border bg-theme-surface-raised p-3">
                <dt className="text-xs text-theme-text-dim">Daily cap</dt>
                <dd className="mt-1 font-theme-mono text-sm font-semibold text-theme-text">
                  {summary.dailyCap}
                </dd>
              </div>
              <div className="rounded border border-theme-surface-border bg-theme-surface-raised p-3">
                <dt className="text-xs text-theme-text-dim">Dry run</dt>
                <dd className="mt-1 font-theme-mono text-sm font-semibold text-theme-text">
                  {summary.dryRun ? "Enabled" : "Disabled"}
                </dd>
              </div>
              <div className="rounded border border-theme-surface-border bg-theme-surface-raised p-3">
                <dt className="text-xs text-theme-text-dim">Kill switch</dt>
                <dd
                  className={[
                    "mt-1 font-theme-mono text-sm font-semibold",
                    summary.killSwitch ? "text-theme-err-fg" : "text-theme-ok-fg",
                  ].join(" ")}
                >
                  {summary.killSwitch ? "ACTIVE (All sends halted)" : "Off"}
                </dd>
              </div>
            </dl>
          </div>
        )}

        {activeTab === "schedule" && (
          <div className="space-y-2">
            <h2 className="font-semibold text-theme-text">Schedule &amp; Automation</h2>
            <p className="text-xs text-theme-text-dim">
              Cron: <code className="font-theme-mono text-theme-text">{summary.scheduleCron}</code>{" "}
              · Timezone: <code className="font-theme-mono text-theme-text">{summary.timezone}</code>
            </p>
          </div>
        )}

        {activeTab === "appearance" && (
          <div className="space-y-2">
            <h2 className="font-semibold text-theme-text">Appearance &amp; Keys</h2>
            <p className="text-xs text-theme-text-dim">
              Active UI theme:{" "}
              <code className="font-theme-mono text-theme-text">{summary.uiTheme}</code>. LLM API
              keys are write-only and never echoed back.
            </p>
          </div>
        )}
      </section>
    </main>
  );
}
