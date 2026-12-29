// Accounts registry (PANT-1941): list_accounts / update_account over a real
// MCP client, plus the registry's own reads and writes. Invented accounts
// and an invented secret only; config and db live in temp dirs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runProfileImportCli } from "../../lib/accounts/profile-import-cli.js";
import { loadAccountsView, removeAccount, upsertAccount } from "../../lib/accounts/registry.js";
import { readRawConfig, saveConfig } from "../../lib/config/save.js";
import { closeDb, getDb, recordScan } from "../../lib/store/index.js";
import { recordTrackerRun } from "../../lib/store/tracker-runs.js";
import { createServer } from "../server.js";

const SECRET_VAR = "GIGRADAR_TEST_ACCOUNTS_BOARD_PASSWORD";
const SECRET_VALUE = "invented-not-a-real-password-7731";

let tmpDataDir: string;
let tmpConfigDir: string;
let originalXdgDataHome: string | undefined;
let originalXdgConfigHome: string | undefined;

beforeEach(() => {
  tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-accounts-test-data-"));
  tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-accounts-test-config-"));
  originalXdgDataHome = process.env.XDG_DATA_HOME;
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_DATA_HOME = tmpDataDir;
  process.env.XDG_CONFIG_HOME = tmpConfigDir;
  process.env[SECRET_VAR] = SECRET_VALUE;
});

afterEach(() => {
  closeDb();
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  delete process.env[SECRET_VAR];
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  fs.rmSync(tmpConfigDir, { recursive: true, force: true });
});

function configDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile: { name: "Test Person", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "UTC" },
    groups: [{
      id: "g1",
      label: "Group 1",
      needs: {
        engagementProfiles: [{
          id: "contract", label: "Contract", types: ["contract"], minRate: 100, highRate: 200,
          maxHours: 20, maxHoursAtHighRate: 40, rateUnit: "hour",
        }],
        freshStageOnly: false,
        remoteOnly: false,
      },
    }],
    sources: [
      { id: "wellfound", enabled: true, settings: { password: `env:${SECRET_VAR}` } },
      { id: "linkedin", enabled: true },
    ],
    ...overrides,
  };
}

const testAccount = {
  id: "wf-test-person",
  platform: "wellfound",
  profileUrl: "https://wellfound.com/u/test-person-invented",
  programs: [{ name: "Example talent network", joined: "2026-03" }],
  signIn: { method: "password" as const, credentialRef: `env:${SECRET_VAR}` },
};

async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer();
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gigradar-test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as { type: string; text: string }[])[0]?.text ?? "";
}

describe("accounts registry writes", () => {
  it("adds, replaces and removes an account through saveConfig()", () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    expect(upsertAccount(testAccount)).toMatchObject({ ok: true, accounts: [testAccount] });
    expect(upsertAccount({ ...testAccount, handle: "test-person-invented" }).ok).toBe(true);
    expect(readRawConfig().accounts).toEqual([{ ...testAccount, handle: "test-person-invented" }]);
    expect(removeAccount("wf-test-person")).toMatchObject({ ok: true, removed: true, accounts: [] });
    expect(removeAccount("wf-test-person")).toMatchObject({ ok: true, removed: false });
  });

  it("refuses a raw credential instead of a reference, and writes nothing", () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const result = upsertAccount({ ...testAccount, signIn: { method: "password", credentialRef: "plain-password" } });
    expect(result.ok).toBe(false);
    expect(readRawConfig().accounts).toBeUndefined();
  });

  it("keeps Workday to one entry with a tenants list", () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const workday = { id: "workday", platform: "workday", tenants: ["harborlabs.wd5.myworkdayjobs.com"] };
    expect(upsertAccount(workday).ok).toBe(true);
    expect(upsertAccount({ ...workday, tenants: [...workday.tenants, "otherco.wd1.myworkdayjobs.com"] }).ok).toBe(true);
    const second = upsertAccount({ id: "workday-otherco", platform: "workday", tenants: ["otherco.wd1.myworkdayjobs.com"] });
    expect(second).toMatchObject({ ok: false, error: expect.stringContaining('add the tenant to "workday"') });
    expect(readRawConfig().accounts).toEqual([{ ...workday, tenants: [...workday.tenants, "otherco.wd1.myworkdayjobs.com"] }]);
  });

  it("refuses duplicate account ids in the document", () => {
    expect(saveConfig(configDoc({ accounts: [testAccount, testAccount] })).ok).toBe(false);
  });
});

describe("loadAccountsView", () => {
  it("derives health from the session, tracker runs and scans, and offers missing accounts", async () => {
    expect(saveConfig(configDoc({ accounts: [testAccount] })).ok).toBe(true);
    const db = getDb();
    const now = new Date("2026-06-10T12:00:00.000Z");
    recordScan([{ sourceId: "wellfound", gigs: [{ sourceId: "wellfound", externalId: "1", title: "Fractional CTO", url: "https://wellfound.com/jobs/1" }] }],
      { db, now: "2026-06-10T06:00:00.000Z" });
    recordTrackerRun({ trackerId: "wellfound", outcome: "ok", ranAt: "2026-06-10T08:00:00.000Z" }, { db });

    const inspected: string[] = [];
    const view = await loadAccountsView(readRawConfig(), {
      db,
      now,
      trackers: [{ id: "wellfound", sourceId: "wellfound" }, { id: "linkedin", sourceId: "linkedin-feed" }],
      inspect: async (cfg) => {
        inspected.push(cfg.id);
        return { readiness: "connected", cookieExpiry: null, vaultExpiry: null };
      },
    });

    expect(inspected).toEqual(["wellfound"]);
    expect(view.health).toEqual([{
      accountId: "wf-test-person",
      overall: "healthy",
      signals: [
        { kind: "session", subject: "wellfound", status: "ok", at: null, detail: "Signed in." },
        { kind: "tracker-sync", subject: "wellfound", status: "ok", at: "2026-06-10T08:00:00.000Z", detail: "Synced." },
        { kind: "source-scan", subject: "wellfound", status: "ok", at: "2026-06-10T06:00:00.000Z", detail: "Returning gigs." },
        { kind: "profile-snapshot", status: "never", at: null, detail: "No profile snapshot yet." },
      ],
    }]);
    expect(view.offers.map((o) => o.platform)).toEqual(["linkedin"]);
    expect(view.platforms.map((p) => p.id)).toContain("linkedin");
    expect(JSON.stringify(view)).not.toContain(SECRET_VALUE);
  });

  it("reports a hand-edited invalid entry instead of hiding it", async () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const raw = { ...readRawConfig(), accounts: [testAccount, { id: "Bad Id", platform: "" }] };
    const view = await loadAccountsView(raw, { db: getDb(), trackers: [], inspect: async () => ({ readiness: "no-login-needed", cookieExpiry: null, vaultExpiry: null }) });
    expect(view.accounts.map((a) => a.id)).toEqual(["wf-test-person"]);
    expect(view.invalid).toHaveLength(1);
    expect(view.invalid[0]?.index).toBe(1);
  });
});

describe("MCP list_accounts / update_account", () => {
  it("writes and lists accounts over MCP without returning a resolved secret", async () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const { client, close } = await connectedClient();
    try {
      const write = await client.callTool({ name: "update_account", arguments: { account: testAccount } });
      expect(write.isError).toBeFalsy();
      expect(JSON.parse(text(write))).toEqual({ ok: true, account: testAccount });

      const list = await client.callTool({ name: "list_accounts", arguments: {} });
      expect(list.isError).toBeFalsy();
      const body = text(list);
      expect(body).not.toContain(SECRET_VALUE);
      const parsed = JSON.parse(body) as { accounts: unknown[]; offers: { platform: string }[] };
      expect(parsed.accounts).toEqual([{ id: "wf-test-person", platform: "wellfound", signIn: "password", health: expect.any(String) }]);
      expect(parsed.offers).toEqual([{ platform: "linkedin", label: expect.any(String) }]);
      expect(body).not.toContain("platforms");

      const one = JSON.parse(text(await client.callTool({ name: "list_accounts", arguments: { id: "wf-test-person" } }))) as {
        account: unknown; health: { accountId: string }; platform: { id: string } | null;
      };
      expect(one.account).toEqual(testAccount);
      expect(one.health.accountId).toBe("wf-test-person");
      expect(one.platform?.id).toBe("wellfound");
      expect((await client.callTool({ name: "list_accounts", arguments: { id: "no-such-account" } })).isError).toBe(true);

      const full = JSON.parse(text(await client.callTool({ name: "list_accounts", arguments: { detail: true } }))) as { accounts: unknown[]; platforms: unknown[] };
      expect(full.accounts).toEqual([testAccount]);
      expect(full.platforms.length).toBeGreaterThan(0);

      const removed = await client.callTool({ name: "update_account", arguments: { removeId: "wf-test-person" } });
      expect(JSON.parse(text(removed))).toEqual({ ok: true, id: "wf-test-person", removed: true });
    } finally {
      await close();
    }
  });

  it("keeps the default answers small however many accounts there are", async () => {
    const accounts = Array.from({ length: 40 }, (_, n) => ({
      ...testAccount,
      id: `account-${n}`,
      notes: "Invented notes that only the full entry carries. ".repeat(10),
    }));
    expect(saveConfig(configDoc({ accounts })).ok).toBe(true);
    const { client, close } = await connectedClient();
    try {
      const list = text(await client.callTool({ name: "list_accounts", arguments: {} }));
      expect(JSON.parse(list).accounts).toHaveLength(40);
      // 40 rows of about 90 characters, plus the unverified catalogue
      // entries of each distinct platform once (PANT-3192), not per account;
      // the full view is well past 100K.
      expect(list.length).toBeLessThan(6_500);
      const full = text(await client.callTool({ name: "list_accounts", arguments: { detail: true } }));
      expect(full.length).toBeGreaterThan(list.length * 5);

      const write = text(await client.callTool({ name: "update_account", arguments: { account: { ...testAccount, id: "account-7" } } }));
      expect(write.length).toBeLessThan(1_000);
    } finally {
      await close();
    }
  });

  it("rejects a raw credential and a call with neither account nor removeId", async () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const { client, close } = await connectedClient();
    try {
      const raw = await client.callTool({ name: "update_account", arguments: { account: { ...testAccount, signIn: { method: "password", credentialRef: SECRET_VALUE } } } });
      expect(raw.isError).toBe(true);
      expect(text(raw)).not.toContain(SECRET_VALUE);
      const empty = await client.callTool({ name: "update_account", arguments: {} });
      expect(empty.isError).toBe(true);
      expect(readRawConfig().accounts).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("stores a secrets-broker reference as it is, and still refuses a value dressed as one", async () => {
    expect(saveConfig(configDoc()).ok).toBe(true);
    const brokerRef = "pantheon:provider=wellfound,kind=password";
    const { client, close } = await connectedClient();
    try {
      const account = { ...testAccount, signIn: { method: "password", credentialRef: brokerRef } };
      expect((await client.callTool({ name: "update_account", arguments: { account } })).isError).toBeFalsy();
      expect((JSON.parse(text(await client.callTool({ name: "list_accounts", arguments: { id: account.id } }))) as { account: unknown }).account).toEqual(account);

      const fake = await client.callTool({ name: "update_account", arguments: { account: { ...account, signIn: { method: "password", credentialRef: `pantheon:${SECRET_VALUE}` } } } });
      expect(fake.isError).toBe(true);
      expect(text(fake)).not.toContain(SECRET_VALUE);
      expect(readRawConfig().accounts).toEqual([account]);
    } finally {
      await close();
    }
  });
});

describe("profile imports", () => {
  it("imports saved HTML over MCP and a later capture through the CLI", async () => {
    expect(saveConfig(configDoc({ accounts: [testAccount] })).ok).toBe(true);
    const { client, close } = await connectedClient();
    try {
      const result = await client.callTool({
        name: "import_profile_snapshot",
        arguments: {
          accountId: testAccount.id,
          takenAt: "2026-06-09T17:00:00-04:00",
          html: `<section data-profile-view="public">
            <h1 data-test="ProfileHeadline">Fractional CTO</h1>
            <p itemprop="addressLocality">Sample City</p>
            <p data-test="ProfileBio">I help fictional studios ship.</p>
            <span itemprop="jobTitle">Technical Director</span>
            <span itemprop="knowsAbout">TypeScript</span>
            <span itemprop="priceRange">$125/hour</span>
            <span itemprop="availability">July</span>
            <a itemprop="sameAs" href="/portfolio">Portfolio</a>
            <meta itemprop="reviewCount" content="0">
            <span data-profile-field="completenessHints">Add an example project</span>
          </section><section data-profile-view="preview">
            <h1 data-test="ProfileHeadline">Engineering Lead</h1>
          </section><section data-profile-view="client">
            <h1 data-test="ProfileHeadline">Technology Advisor</h1>
          </section>`,
        },
      });
      expect(result.isError, text(result)).toBeFalsy();
      expect(JSON.parse(text(result))).toMatchObject({
        imported: [{
          snapshot: {
            view: "public",
            takenAt: "2026-06-09T21:00:00.000Z",
            fields: {
              headline: "Fractional CTO", location: "Sample City", summary: "I help fictional studios ship.",
              titles: ["Technical Director"], skills: ["TypeScript"], rate: "$125/hour",
              availability: "July", links: ["https://wellfound.com/portfolio"], testimonialCount: 0,
              completenessHints: ["Add an example project"],
            },
          },
        }, { snapshot: { view: "preview" } }, { snapshot: { view: "client" } }],
      });

      const capture = path.join(tmpDataDir, "capture.json");
      fs.writeFileSync(capture, JSON.stringify({ views: [{ headline: "Technology Lead" }] }));
      const later = await runProfileImportCli([
        "--account", testAccount.id, "--snapshot", capture, "--view", "preview", "--taken-at", "2026-06-10T11:00:00Z",
      ]);
      expect(later.imported[0]).toMatchObject({
        previousTakenAt: "2026-06-09T21:00:00.000Z",
        changes: [{ field: "headline", before: "Engineering Lead", after: "Technology Lead" }],
      });
      expect(later.viewDifferences).toContainEqual({
        fromView: "client", toView: "preview",
        changes: [{ field: "headline", before: "Technology Advisor", after: "Technology Lead" }],
      });

      const view = await loadAccountsView(readRawConfig(), {
        now: new Date("2026-06-10T12:00:00Z"),
        trackers: [],
        inspect: async () => ({ readiness: "connected", cookieExpiry: null, vaultExpiry: null }),
      });
      expect(view.health[0]?.signals).toContainEqual(expect.objectContaining({
        kind: "profile-snapshot", status: "ok", at: "2026-06-10T11:00:00.000Z",
      }));
    } finally {
      await close();
    }
  });
});
