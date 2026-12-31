// The settings the delivery tick reads (PANT-4782). It uses the raw config:
// no secret is resolved to send a notification, and a config that no longer
// loads (often the very thing to tell the person about) does not silence it.
import { ConfigSchema } from "../config/schema.js";
import { ownerTimeZone } from "../config/owner-zone.js";
import { readRawConfig } from "../config/save.js";
import type { DeliveryConfig } from "./deliver.js";

export function readDeliveryConfig(): { config: DeliveryConfig; timeZone: string } {
  const timeZone = ownerTimeZone();
  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig() as Record<string, unknown>;
  } catch {
    return { config: {}, timeZone };
  }
  const notify = ConfigSchema.shape.notify.safeParse(raw.notify);
  const sources = Array.isArray(raw.sources) ? raw.sources : [];
  return {
    timeZone,
    config: {
      ...(notify.success && notify.data ? { notify: notify.data } : {}),
      notifyOnGreenMatch: raw.notifyOnGreenMatch === true,
      sources: sources.flatMap((s: unknown) => {
        const source = s as { id?: unknown; enabled?: unknown } | null;
        return typeof source?.id === "string" ? [{ id: source.id, enabled: source.enabled === true }] : [];
      }),
    },
  };
}
