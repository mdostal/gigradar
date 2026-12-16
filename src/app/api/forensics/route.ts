import { NextResponse } from "next/server";
import {
  LABELED_ENTITY_KINDS,
  LABEL_EVIDENCE_KINDS,
  SCAM_CATEGORIES,
  SCAM_SOURCE_CHANNELS,
  buildForensicsExport,
  getMarketForensicsReport,
  listEntityEvidence,
  rebuildRepostChains,
  recordEntityEvidence,
  recordScamIncident,
  toMarkdownReport,
  type LabelEvidenceKind,
  type LabeledEntityKind,
  type ScamCategory,
  type ScamSourceChannel,
} from "@/lib/store/market-forensics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Without `format`: the dashboard's own report. `format=json|markdown`: the
 * publication export, anonymized unless `named=1`.
 */
export function GET(request: Request): Response {
  const headers = { "Cache-Control": "no-store" };
  try {
    const url = new URL(request.url);
    const shouldSync =
      url.searchParams.get("sync") === "1" || url.searchParams.get("sync") === "true";
    const format = url.searchParams.get("format");
    const named = url.searchParams.get("named") === "1" || url.searchParams.get("named") === "true";
    const topLimitParam = url.searchParams.get("topLimit");
    const topLimit =
      topLimitParam && Number.isInteger(Number(topLimitParam)) && Number(topLimitParam) > 0
        ? Math.min(50, Number(topLimitParam))
        : undefined;

    if (shouldSync) {
      rebuildRepostChains();
    }

    const report = getMarketForensicsReport({ topLimit });

    const filename = `gigradar-market-forensics-${named ? "named" : "anonymized"}`;

    if (format === "markdown") {
      const md = toMarkdownReport(report, { named });
      return new Response(md, {
        status: 200,
        headers: {
          ...headers,
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": `inline; filename="${filename}.md"`,
        },
      });
    }

    if (format === "json") {
      return NextResponse.json(buildForensicsExport(report, { named }), {
        headers: { ...headers, "Content-Disposition": `inline; filename="${filename}.json"` },
      });
    }

    if (format !== null) {
      return NextResponse.json(
        { error: `Unsupported format "${format}"; expected json or markdown` },
        { status: 400, headers },
      );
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

    if (action === "record_evidence") {
      const company = typeof body.company === "string" ? body.company.trim() : "";
      const entityKind = typeof body.entityKind === "string" ? body.entityKind : "";
      const evidenceKind = typeof body.evidenceKind === "string" ? body.evidenceKind : "";
      if (
        !company ||
        !(LABELED_ENTITY_KINDS as readonly string[]).includes(entityKind) ||
        !(LABEL_EVIDENCE_KINDS as readonly string[]).includes(evidenceKind)
      ) {
        return NextResponse.json(
          { error: "company, entityKind and evidenceKind are required" },
          { status: 400, headers },
        );
      }
      let recorded;
      try {
        recorded = recordEntityEvidence({
          company,
          entityKind: entityKind as LabeledEntityKind,
          evidenceKind: evidenceKind as LabelEvidenceKind,
          evidenceRef: typeof body.evidenceRef === "string" ? body.evidenceRef : undefined,
          urls: Array.isArray(body.urls)
            ? body.urls.filter((u): u is string => typeof u === "string")
            : undefined,
          note: typeof body.note === "string" ? body.note : null,
        });
      } catch (e) {
        return NextResponse.json(
          { error: e instanceof Error ? e.message : String(e) },
          { status: 400, headers },
        );
      }
      return NextResponse.json(
        {
          ok: true,
          recorded,
          evidence: listEntityEvidence({ company }),
          report: getMarketForensicsReport(),
        },
        { status: 201, headers },
      );
    }

    return NextResponse.json(
      { error: "Unsupported action; expected 'sync', 'record_incident' or 'record_evidence'" },
      { status: 400, headers },
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: message }, { status: 500, headers });
  }
}
