import { readRawConfig } from "@/lib/config/save";
import { resolveUiTheme } from "@/lib/ui-theme";
import { SettingsClient, type SettingsSummary } from "./settings-client";

export const dynamic = "force-dynamic";

export default function SettingsPage() {
  const raw = readRawConfig();
  const submitPolicy =
    typeof raw.submitPolicy === "object" && raw.submitPolicy !== null
      ? (raw.submitPolicy as Record<string, unknown>)
      : {};
  const autoFire =
    typeof raw.autoFire === "object" && raw.autoFire !== null
      ? (raw.autoFire as Record<string, unknown>)
      : {};
  const schedule =
    typeof raw.schedule === "object" && raw.schedule !== null
      ? (raw.schedule as Record<string, unknown>)
      : {};
  const sources =
    typeof raw.sources === "object" && raw.sources !== null
      ? Object.keys(raw.sources as Record<string, unknown>)
      : [];

  const summary: SettingsSummary = {
    uiTheme: resolveUiTheme(raw.uiTheme),
    submitMode: typeof submitPolicy.defaultMode === "string" ? submitPolicy.defaultMode : "manual",
    dailyCap: typeof submitPolicy.dailyCap === "number" ? submitPolicy.dailyCap : 8,
    dryRun: Boolean(submitPolicy.dryRun),
    killSwitch: Boolean(autoFire.killSwitch),
    scheduleCron: typeof schedule.cron === "string" ? schedule.cron : "Not scheduled",
    timezone: typeof schedule.timezone === "string" ? schedule.timezone : "Local",
    sourceIds: sources,
    hasConfig: Object.keys(raw).length > 0,
  };

  return <SettingsClient summary={summary} />;
}
