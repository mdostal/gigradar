/**
 * Multi-platform Recording Adapters (Circleback, Fathom, Loom) for GigRadar (PANT-2597).
 *
 * Generic OSS core interface: reads only from configured local/env adapters
 * without hardcoding user-specific data or credentials.
 */

export type RecordingProvider = "circleback" | "fathom" | "loom" | "manual";

export interface RecordingItem {
  id: string;
  provider: RecordingProvider;
  title: string;
  recordedAt: string;
  durationMinutes: number;
  participants: string[];
  summary?: string;
  url?: string;
  linkedEngagementId?: string;
  linkedGigKey?: string;
}

export interface RecordingAdapterStatus {
  provider: RecordingProvider;
  label: string;
  configured: boolean;
  envHint: string;
}

export function getRecordingAdapterStatuses(env: Record<string, string | undefined> = process.env): RecordingAdapterStatus[] {
  return [
    {
      provider: "circleback",
      label: "Circleback",
      configured: Boolean(env.CIRCLEBACK_API_KEY?.trim() || env.CIRCLEBACK_WEBHOOK_SECRET?.trim()),
      envHint: "CIRCLEBACK_API_KEY",
    },
    {
      provider: "fathom",
      label: "Fathom",
      configured: Boolean(env.FATHOM_API_KEY?.trim()),
      envHint: "FATHOM_API_KEY",
    },
    {
      provider: "loom",
      label: "Loom",
      configured: Boolean(env.LOOM_API_KEY?.trim()),
      envHint: "LOOM_API_KEY",
    },
  ];
}

export function filterRecordings(
  items: RecordingItem[],
  filters: { provider?: RecordingProvider | "all"; query?: string } = {},
): RecordingItem[] {
  const q = filters.query?.trim().toLowerCase() ?? "";
  return items.filter((item) => {
    if (filters.provider && filters.provider !== "all" && item.provider !== filters.provider) {
      return false;
    }
    if (q) {
      const hay = `${item.title} ${item.summary ?? ""} ${item.participants.join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
