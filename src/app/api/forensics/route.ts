import { NextResponse } from "next/server";
import {
  SCAM_CATEGORIES,
  SCAM_SOURCE_CHANNELS,
  getMarketForensicsReport,
  rebuildRepostChains,
  recordScamIncident,
  toMarkdownReport,
  type ScamCategory,
  type ScamSourceChannel,
} from "@/lib/store/market-forensics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function GET(request: Request): Response {
  const headers = { "Cache-Control": "no-store" };
  try {
    const url = new URL(request.url);
    const shouldSync =
      url.searchParams.get("sync") === "1" || url.searchParams.get("sync") === "true";
    const format = url.searchParams.get("format") ?? "json";
    const anonymize =
      url.searchParams.get("anonymize") === "1" ||
      url.searchParams.get("anonymize") === "true";
    const topLimitParam = url.searchParams.get("topLimit");
    const topLimit =
      topLimitParam && Number.isInteger(Number(topLimitParam)) && Number(topLimitParam) > 0
        ? Math.min(50, Number(topLimitParam))
        : undefined;

    if (shouldSync) {
      rebuildRepostChains();
    }

    const report = getMarketForensicsReport({ topLimit });

    if (format === "markdown") {
      const md = toMarkdownReport(report, { anonymize });
      return new Response(md, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `inline; filename="gigradar-market-forensics${anonymize ? "-anon" : ""}.md"`,
        },
      });
    }

    return NextResponse.json(report, { headers });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: message }, { status: 500, headers });
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  const headers = { "Cache-Control": "no-store" };
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers });
  }

  try {
    const action = typeof body.action === "string" ? body.action : undefined;

    if (action === "sync" || action === "sync_repost_chains") {
      const sync = rebuildRepostChains();
      const report = getMarketForensicsReport();
      return NextResponse.json({ ok: true, sync, report }, { headers });
    }

    if (action === "record_incident" || (!action && typeof body.category === "string")) {
      const category = typeof body.category === "string" ? body.category : "";
      if (!(SCAM_CATEGORIES as readonly string[]).includes(category)) {
        return NextResponse.json(
          { error: `Invalid category "${category}"` },
          { status: 400, headers },
        );
      }
      const entityName = typeof body.entityName === "string" ? body.entityName.trim() : "";
      const summary = typeof body.summary === "string" ? body.summary.trim() : "";
      if (!entityName || !summary) {
        return NextResponse.json(
          { error: "entityName and summary are required" },
          { status: 400, headers },
        );
      }

      const sourceChannelRaw =
        typeof body.sourceChannel === "string" ? body.sourceChannel : "manual";
      if (!(SCAM_SOURCE_CHANNELS as readonly string[]).includes(sourceChannelRaw)) {
        return NextResponse.json(
          { error: `Invalid sourceChannel "${sourceChannelRaw}"` },
          { status: 400, headers },
        );
      }

      const incident = recordScamIncident({
        id: typeof body.id === "string" ? body.id : undefined,
        occurredAt: typeof body.occurredAt === "string" ? body.occurredAt : undefined,
        category: category as ScamCategory,
        entityName,
        senderName: typeof body.senderName === "string" ? body.senderName : null,
        senderEmail: typeof body.senderEmail === "string" ? body.senderEmail : null,
        senderDomain: typeof body.senderDomain === "string" ? body.senderDomain : null,
        platformFunnelSource:
          typeof body.platformFunnelSource === "string" ? body.platformFunnelSource : null,
        platformFunnelTarget:
          typeof body.platformFunnelTarget === "string" ? body.platformFunnelTarget : null,
        gigKey: typeof body.gigKey === "string" ? body.gigKey : null,
        url: typeof body.url === "string" ? body.url : null,
        summary,
        evidenceExcerpt:
          typeof body.evidenceExcerpt === "string" ? body.evidenceExcerpt : null,
        sourceChannel: sourceChannelRaw as ScamSourceChannel,
        verified: typeof body.verified === "boolean" ? body.verified : true,
      });

      const report = getMarketForensicsReport();
      return NextResponse.json({ ok: true, incident, report }, { status: 201, headers });
    }

    return NextResponse.json(
      { error: "Unsupported action; expected 'sync' or 'record_incident'" },
      { status: 400, headers },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: message }, { status: 500, headers });
  }
}
