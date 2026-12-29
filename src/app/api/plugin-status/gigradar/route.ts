import { NextResponse } from "next/server";
import { getPluginRegistrySnapshot } from "@/lib/plugins/registry";

export const dynamic = "force-dynamic";

/**
 * Disabled-profile guard & Pantheon web plugin status endpoint (PANT-1216 / PANT-2599).
 * Returns clean JSON status without leaking secrets or 500ing when disabled.
 */
export async function GET() {
  const disabled = process.env.GIGRADAR_PROFILE_DISABLED === "1";
  if (disabled) {
    return NextResponse.json(
      {
        plugin: "gigradar",
        enabled: false,
        reason: "GigRadar profile is disabled in this environment.",
      },
      { status: 503 },
    );
  }

  const registry = await getPluginRegistrySnapshot();
  return NextResponse.json({
    plugin: "gigradar",
    enabled: true,
    embedSupported: true,
    activePlugins: registry.activeCount,
    failClosedPlugins: registry.failClosedCount,
    checkedAt: registry.checkedAt,
  });
}
