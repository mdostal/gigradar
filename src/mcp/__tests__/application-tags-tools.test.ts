// record_application and import_applications set the application tags
// (PANT-3110): explicit discoveryBoard / applyPlatforms first, then derived
// with the owner's Config.platformAliases. Every board, id and URL is invented.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/notify/desktop.js", () => ({ sendDesktopNotification: vi.fn(async () => undefined) }));

import { saveConfig } from "../../lib/config/save.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";
const blank = { resumeUsed: null, answersUsed: null, confirmation: null };
type Tagged = { gigKey: string; channel: string; discoveryBoard: string; applyPlatforms: string[]; tagsProvenance: string };

function setup() {
  saveConfig(validConfigDoc({ platformAliases: { privateboard: { aliases: ["pb"], hosts: ["privateboard.test"] } } }));
}

describe("record_application tags", () => {
  it("stores explicit tags as given", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      atsUrl: ATS, title: "Staff Engineer", channel: "manual", ...blank,
      discoveryBoard: "wellfound", applyPlatforms: ["talenthop", "greenhouse"],
    })) as Tagged;
    expect(recorded).toMatchObject({ channel: "manual", discoveryBoard: "wellfound", applyPlatforms: ["talenthop", "greenhouse"], tagsProvenance: "recorded" });
  });

  it("derives them with the config's platform aliases when omitted", async () => {
    setup();
    const recorded = parseJsonResult(await callTool("record_application", {
      atsUrl: ATS, title: "Staff Engineer", channel: "PB>greenhouse", ...blank,
    })) as Tagged;
    expect(recorded).toMatchObject({ channel: "PB>greenhouse", discoveryBoard: "privateboard", applyPlatforms: ["greenhouse"], tagsProvenance: "recorded" });
  });
});

describe("import_applications tags", () => {
  it("sets the tags on each imported row", async () => {
    setup();
    const result = parseJsonResult(await callTool("import_applications", {
      applications: [
        { url: ATS, title: "Staff Engineer", channel: "pb" },
        { url: "https://careers.example.org/openings/4411", title: "VP Engineering", channel: "manual", discoveryBoard: "wellfound", applyPlatforms: ["careers.example.org"] },
      ],
    })) as { recorded: number; rows: { gigKey: string }[] };
    expect(result.recorded).toBe(2);
    const { getDb } = await import("../../lib/store/db.js");
    const rows = result.rows.map((r) => ({ ...getDb().prepare("SELECT discovery_board, apply_platforms, tags_provenance FROM applications WHERE gig_key = ?").get(r.gigKey) }));
    expect(rows).toEqual([
      { discovery_board: "privateboard", apply_platforms: '["greenhouse"]', tags_provenance: "recorded" },
      { discovery_board: "wellfound", apply_platforms: '["careers.example.org"]', tags_provenance: "recorded" },
    ]);
  });
});
