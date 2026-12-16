import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../../lib/config/schema.js";
import { recordScan } from "../../lib/store/index.js";
import { connectedClient, useIsolatedGigradarHome, validConfigDoc, writeHandEditedConfig } from "./mcp-test-helpers.js";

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

async function callRaw(client: Awaited<ReturnType<typeof connectedClient>>["client"], name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

function seedRepost() {
  recordScan([
    {
      sourceId: "linkedin",
      gigs: [
        { sourceId: "linkedin", externalId: "rep-1", title: "Staff AI Engineer", company: "Mercor", url: "https://linkedin.com/jobs/view/rep-1" },
        { sourceId: "linkedin", externalId: "rep-2", title: "Staff AI Engineer (Remote)", company: "Mercor", url: "https://linkedin.com/jobs/view/rep-2" },
        { sourceId: "linkedin", externalId: "el-1", title: "Senior Actuary", company: "Ethos Life", url: "https://linkedin.com/jobs/view/el-1" },
      ],
    },
  ]);
}

describe("market forensics MCP tools", () => {
  it("item 1: has no page, /api route or nav item; the tools are the surface", () => {
    const root = path.resolve(__dirname, "../../..");
    expect(fs.existsSync(path.join(root, "src/app/forensics"))).toBe(false);
    expect(fs.existsSync(path.join(root, "src/app/api/forensics"))).toBe(false);
    const nav = fs.readFileSync(path.join(root, "src/app/nav-header.tsx"), "utf8");
    expect(nav).not.toMatch(/forensics/i);
  });

  it("item 2: accepts the owner's lists in config, empty by default", () => {
    expect(ConfigSchema.safeParse(validConfigDoc()).success).toBe(true);
    expect(
      ConfigSchema.safeParse(validConfigDoc({ marketForensics: { platformHarvesters: ["Ethos", "Mercor"], staffingAgencies: [] } })).success,
    ).toBe(true);
    expect(ConfigSchema.safeParse(validConfigDoc({ marketForensics: { platformHarvesters: [""] } })).success).toBe(false);
  });

  it("labels nothing without owner lists, and only whole names with them", async () => {
    seedRepost();
    const { client, close } = await connectedClient();
    try {
      await callJson(client, "sync_repost_chains", {});
      let report = (await callJson(client, "get_market_forensics", {})) as {
        platformHarvesterFunnels: { platforms: unknown[] };
        topChains: Array<{ company: string; entityKind: string }>;
      };
      expect(report.platformHarvesterFunnels.platforms).toEqual([]);
      expect(report.topChains.map((c) => c.entityKind)).toEqual(["employer"]);

      writeHandEditedConfig(validConfigDoc({ marketForensics: { platformHarvesters: ["Ethos", "Mercor"] } }));
      await callJson(client, "sync_repost_chains", {});
      report = await callJson(client, "get_market_forensics", {});
      expect(report.topChains.map((c) => [c.company, c.entityKind])).toEqual([["Mercor", "platform_harvester"]]);
      expect(report.platformHarvesterFunnels.platforms).toMatchObject([{ platform: "Mercor", basis: "owner_list", verified: true }]);
    } finally {
      await close();
    }
  });

  it("syncs chains, gates verification on evidence, and anonymizes JSON and Markdown", async () => {
    seedRepost();
    const { client, close } = await connectedClient();
    try {
      const synced = (await callJson(client, "sync_repost_chains", { includeTopChains: true })) as {
        analyticsOnly: boolean;
        chainsUpserted: number;
        topChains: Array<{ sameBoardRepostCount: number }>;
      };
      expect(synced.analyticsOnly).toBe(true);
      expect(synced.chainsUpserted).toBe(1);
      expect(synced.topChains[0]).toMatchObject({ sameBoardRepostCount: 1 });

      const refused = await callRaw(client, "record_scam_incident", {
        id: "mcp-inc-1",
        category: "platform_harvest",
        entityName: "Mercor",
        summary: "Bait listing.",
        verified: true,
      });
      expect(refused.isError).toBe(true);

      const recorded = (await callJson(client, "record_scam_incident", {
        id: "mcp-inc-1",
        occurredAt: "2026-12-10T10:00:00.000Z",
        category: "platform_harvest",
        entityName: "Mercor",
        platformFunnelSource: "BaitBrand",
        platformFunnelTarget: "Mercor",
        summary: "BaitBrand listing redirected to a vetting funnel.",
        sourceChannel: "board",
      })) as { incident: { id: string; verified: boolean } };
      expect(recorded.incident).toMatchObject({ id: "mcp-inc-1", verified: false });

      const listed = (await callJson(client, "list_scam_incidents", { category: "platform_harvest" })) as {
        incidents: Array<{ id: string }>;
        total: number;
      };
      expect(listed.total).toBe(1);

      const report = (await callJson(client, "get_market_forensics", {})) as {
        kpis: { multiIdRoleCount: number; totalScamIncidents: number; verifiedScamIncidents: number };
        ghosting: { all: { total: number } };
        pulls: { applications: number };
      };
      expect(report.kpis).toMatchObject({ multiIdRoleCount: 1, totalScamIncidents: 1, verifiedScamIncidents: 0 });

      const anonJson = await callJson(client, "get_market_forensics", { anonymize: true });
      const md = (await callJson(client, "get_market_forensics", { format: "markdown", anonymize: true })) as {
        format: string;
        markdown: string;
      };
      expect(md.format).toBe("markdown");
      expect(md.markdown).toContain("# GigRadar Market Forensics Snapshot");
      for (const out of [JSON.stringify(anonJson), JSON.stringify(md)]) {
        for (const name of ["Mercor", "BaitBrand", "Staff AI Engineer", "vetting funnel"]) expect(out).not.toContain(name);
      }
      expect(anonJson.anonymized).toBe(true);
    } finally {
      await close();
    }
  });
});
