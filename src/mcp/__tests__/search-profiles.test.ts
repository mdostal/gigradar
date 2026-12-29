// Search profiles (#660) over MCP: every tool takes `searchProfile`,
// defaults to the owner's, and names the active profile once the install
// runs more than one search. Invented fixtures only.
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { saveConfig } from "../../lib/config/save.js";
import { recordScan } from "../../lib/store/index.js";
import { runInProfile } from "../../lib/store/profile-context.js";
import { callTool, connectedClient, makeGig, useIsolatedGigradarHome, validConfigDoc } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

// Removing a profile asks Portunus for its entries; never reach the host's own vault.
beforeEach(() => vi.stubEnv("PATH", path.join(os.tmpdir(), "gigradar-no-host-binaries")));
afterEach(() => vi.unstubAllEnvs());

type Content = { type: string; text: string }[];
const texts = (r: unknown) => (((r as { content?: unknown }).content ?? []) as Content).map((c) => c.text);

const friendArgs = {
  label: "Kim Fixture",
  person: { name: "Kim Fixture", roles: ["Designer"], skills: ["Figma"], timezone: "UTC" },
  groups: (validConfigDoc().groups as unknown[]),
  mayShare: ["name", "portfolio"],
};

function ownerConfig(): void {
  const saved = saveConfig(validConfigDoc());
  if (!saved.ok) throw new Error(saved.error);
}

describe("searchProfile on MCP tools", () => {
  it("every tool accepts an optional searchProfile", async () => {
    const { client, close } = await connectedClient();
    try {
      const { tools } = await client.listTools();
      for (const tool of tools) {
        const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
        expect(schema.properties?.searchProfile, tool.name).toBeDefined();
        expect(schema.required ?? [], tool.name).not.toContain("searchProfile");
      }
    } finally {
      await close();
    }
  });

  it("adds nothing to results on a single-profile install", async () => {
    ownerConfig();
    const result = await callTool("list_gigs");
    expect(result.isError).toBeFalsy();
    expect(texts(result)).toHaveLength(1);
  });

  it("adds a profile in manual mode and runs each tool for the profile it names, defaulting to the owner's", async () => {
    ownerConfig();
    const added = await callTool("add_search_profile", friendArgs);
    expect(added.isError).toBeFalsy();
    const profile = JSON.parse(texts(added)[0]!) as { id: string; consent: { mayShare: string[] } };
    expect(profile.id).toBe("kim-fixture");
    expect(profile.consent.mayShare).toEqual(["name", "portfolio"]);

    runInProfile("kim-fixture", () => recordScan([{ sourceId: "fixture", gigs: [makeGig({ sourceId: "fixture", externalId: "f1", title: "Friend's gig" })] }]));
    recordScan([{ sourceId: "fixture", gigs: [makeGig({ sourceId: "fixture", externalId: "o1", title: "Owner's gig" })] }]);

    const ownerList = await callTool("list_gigs");
    expect(texts(ownerList)[0]).toContain("Owner's gig");
    expect(texts(ownerList)[0]).not.toContain("Friend's gig");
    expect(texts(ownerList).at(-1)).toBe("Search profile: Owner (owner)");

    const friendList = await callTool("list_gigs", { searchProfile: "kim-fixture" });
    expect(texts(friendList)[0]).toContain("Friend's gig");
    expect(texts(friendList)[0]).not.toContain("Owner's gig");
    expect(texts(friendList).at(-1)).toBe("Search profile: Kim Fixture (kim-fixture)");

    const policy = await callTool("get_submit_policy", { searchProfile: "kim-fixture" });
    expect(texts(policy)[0]).toContain('"manual"');
  });

  it("refuses a profile that does not exist", async () => {
    ownerConfig();
    const result = await callTool("list_gigs", { searchProfile: "nobody" });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/does not exist/);
  });

  it("still needs a real edit when the only argument is searchProfile", async () => {
    ownerConfig();
    await callTool("add_search_profile", friendArgs);
    const result = await callTool("update_config", { searchProfile: "kim-fixture" });
    expect(result.isError).toBe(true);
  });

  it("pauses, lists and removes a profile", async () => {
    ownerConfig();
    await callTool("add_search_profile", friendArgs);
    expect((await callTool("pause_search_profile", { id: "kim-fixture" })).isError).toBeFalsy();
    const listed = JSON.parse(texts(await callTool("list_search_profiles"))[0]!) as { active: string; profiles: { id: string; status: string }[] };
    expect(listed.active).toBe("owner");
    expect(listed.profiles.map((p) => [p.id, p.status])).toEqual([["owner", "active"], ["kim-fixture", "paused"]]);

    expect((await callTool("remove_search_profile", { id: "kim-fixture", confirm: "nope" })).isError).toBe(true);
    expect((await callTool("remove_search_profile", { id: "kim-fixture", confirm: "kim-fixture" })).isError).toBeFalsy();
    const after = JSON.parse(texts(await callTool("list_search_profiles"))[0]!) as { profiles: { id: string }[] };
    expect(after.profiles.map((p) => p.id)).toEqual(["owner"]);
  });
});
