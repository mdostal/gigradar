import { describe, expect, it } from "vitest";
import { recordScan } from "../../lib/store/index.js";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

async function callJson(
  client: Awaited<ReturnType<typeof connectedClient>>["client"],
  name: string,
  args: Record<string, unknown>,
) {
  const res = await client.callTool({ name, arguments: args });
  expect(res.isError).not.toBe(true);
  const text =
    (res.content as { type: string; text: string }[]).find((c) => c.type === "text")?.text ?? "{}";
  return JSON.parse(text);
}

describe("market forensics MCP tools", () => {
  it("syncs repost chains, records/lists scam incidents, and exports JSON & Markdown forensics", async () => {
    recordScan([
      {
        sourceId: "linkedin",
        gigs: [
          {
            sourceId: "linkedin",
            externalId: "rep-1",
            title: "Staff AI Engineer",
            company: "Mercor",
            url: "https://linkedin.com/jobs/view/rep-1",
          },
          {
            sourceId: "linkedin",
            externalId: "rep-2",
            title: "Staff AI Engineer (Remote)",
            company: "Mercor",
            url: "https://linkedin.com/jobs/view/rep-2",
          },
        ],
      },
    ]);

    const { client, close } = await connectedClient();
    try {
      const synced = (await callJson(client, "sync_repost_chains", {
        includeTopChains: true,
      })) as {
        analyticsOnly: boolean;
        chainsUpserted: number;
        topChains: Array<{ chainKey: string; distinctUrlCount: number }>;
      };
      expect(synced.analyticsOnly).toBe(true);
      expect(synced.chainsUpserted).toBe(1);
      expect(synced.topChains[0]).toMatchObject({
        chainKey: "mercor::staff ai engineer",
        distinctUrlCount: 2,
      });

      const recorded = (await callJson(client, "record_scam_incident", {
        id: "mcp-inc-1",
        occurredAt: "2026-12-10T10:00:00.000Z",
        category: "platform_harvest",
        entityName: "Mercor",
        platformFunnelSource: "Begun",
        platformFunnelTarget: "Mercor",
        summary: "Begun listing redirected to Mercor AI vetting funnel.",
        sourceChannel: "board",
      })) as { incident: { id: string; category: string } };
      expect(recorded.incident).toMatchObject({
        id: "mcp-inc-1",
        category: "platform_harvest",
      });

      const listed = (await callJson(client, "list_scam_incidents", {
        category: "platform_harvest",
      })) as { incidents: Array<{ id: string }>; total: number };
      expect(listed.total).toBe(1);
      expect(listed.incidents[0]?.id).toBe("mcp-inc-1");

      // Default export is anonymized: no company names leave.
      const anon = (await callJson(client, "get_market_forensics", {})) as {
        mode: string;
        analyticsOnly: boolean;
        kpis: { multiUrlRoleCount: number; totalScamIncidents: number };
        funnels: Array<{ source: string; target: string; evidence?: string[] }>;
      };
      expect(anon.mode).toBe("anonymized");
      expect(anon.analyticsOnly).toBe(true);
      expect(anon.kpis.multiUrlRoleCount).toBe(1);
      expect(anon.kpis.totalScamIncidents).toBe(1);
      expect(anon.funnels[0]).toEqual({
        // Mercor already got its alias from the reposter table.
        source: "Entity #2",
        target: "Entity #1",
        incidents: 1,
        latest: "2026-12-10",
      });
      expect(JSON.stringify(anon).toLowerCase()).not.toMatch(/mercor|begun/);

      const evidence = (await callJson(client, "record_entity_evidence", {
        company: "Mercor",
        entityKind: "platform_harvester",
        evidenceKind: "chain",
        evidenceRef: "mercor::staff ai engineer",
      })) as { recorded: unknown[]; evidence: Array<{ evidenceRef: string }> };
      expect(evidence.recorded).toHaveLength(1);

      const named = (await callJson(client, "get_market_forensics", { named: true })) as {
        mode: string;
        funnels: Array<{ source: string; target: string; evidence: string[] }>;
        platforms: Array<{ entity: string; kind: string; evidence: string[] }>;
      };
      expect(named.mode).toBe("named");
      expect(named.funnels[0]).toMatchObject({
        source: "Begun",
        target: "Mercor",
        evidence: ["incident:mcp-inc-1"],
      });
      expect(named.platforms.find((p) => p.entity === "Mercor")).toMatchObject({
        kind: "Platform Harvester",
        evidence: ["chain:mercor::staff ai engineer"],
      });

      const mdReport = (await callJson(client, "get_market_forensics", {
        format: "markdown",
      })) as { format: string; mode: string; markdown: string };
      expect(mdReport.format).toBe("markdown");
      expect(mdReport.mode).toBe("anonymized");
      expect(mdReport.markdown).toContain("# GigRadar Market Forensics Snapshot");
      expect(mdReport.markdown).toContain("Entity #1");
      expect(mdReport.markdown.toLowerCase()).not.toMatch(/mercor|begun/);
    } finally {
      await close();
    }
  });
});
