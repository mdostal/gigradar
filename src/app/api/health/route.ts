import { getLastScanCycle } from "@/lib/store/scan-cycles";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET() {
  const headers = { "Cache-Control": "no-store" };
  try {
    getLastScanCycle();
    return Response.json({ service: "gigradar", ok: true }, { headers });
  } catch {
    return Response.json({ service: "gigradar", ok: false }, { status: 503, headers });
  }
}
