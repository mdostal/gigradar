import { readFile } from "node:fs/promises";

export const dynamic = "force-dynamic";

export async function GET() {
  const path = process.env.GIGRADAR_IMPORT_STAMP || "/pantheon/state/gigradar/last-import";
  let lastSyncedAt: string | null = null;
  try {
    const stamp = (await readFile(path, "utf8")).trim();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(stamp) && Number.isFinite(Date.parse(stamp))) {
      lastSyncedAt = stamp;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return Response.json({ error: "Import status unavailable" }, { status: 503 });
    }
  }
  return Response.json({ lastSyncedAt }, { headers: { "Cache-Control": "no-store" } });
}
