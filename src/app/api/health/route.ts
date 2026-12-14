import { getLastScanCycle } from "@/lib/store/scan-cycles";
import { registerCurrentProcess } from "@/lib/status/code-freshness";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    registerCurrentProcess("dashboard");
    getLastScanCycle();
    return Response.json({ service: "gigradar", ok: true }, { headers });
  } catch {
    return Response.json({ service: "gigradar", ok: false }, { status: 503, headers });
  }
}
