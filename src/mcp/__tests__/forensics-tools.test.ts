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

      const report = (await callJson(client, "get_market_forensics", {})) as {
        analyticsOnly: boolean;
        kpis: { multiUrlRoleCount: number; totalScamIncidents: number };
        platformHarvesterFunnels: { funnels: Array<{ source: string; target: string }> };
      };
      expect(report.analyticsOnly).toBe(true);
      expect(report.kpis.multiUrlRoleCount).toBe(1);
      expect(report.kpis.totalScamIncidents).toBe(1);
      expect(report.platformHarvesterFunnels.funnels[0]).toMatchObject({
        source: "Begun",
        target: "Mercor",
      });

      const mdReport = (await callJson(client, "get_market_forensics", {
        format: "markdown",
        anonymize: true,
      })) as { format: string; markdown: string };
      expect(mdReport.format).toBe("markdown");
      expect(mdReport.markdown).toContain("# GigRadar Market Forensics Snapshot");
      expect(mdReport.markdown).toContain("Platform Harvester #1");
    } finally {
      await close();
    }
  });
});
