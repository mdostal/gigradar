// The address an application goes out under (#294). A board account can be
// registered to another address than the one in the apply profile: a source
// says so with `settings.accountEmail`. Neither value is a secret, so this
// reads the raw or the resolved config alike.
import type { Config } from "../types.js";

export function sentFromAddress(config: Pick<Config, "sources" | "applyProfile">, sourceId?: string | null): string | null {
  const account = sourceId ? config.sources?.find((s) => s.id === sourceId)?.settings?.accountEmail : undefined;
  if (typeof account === "string" && account.trim()) return account.trim();
  return config.applyProfile?.email?.trim() || null;
}
