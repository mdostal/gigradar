// Shared setup for the per-module MCP tool suites (PANT-1556): the same
// XDG_DATA_HOME/XDG_CONFIG_HOME isolation server.test.ts uses, a valid
// config document, and a Client connected to the real createServer() over
// InMemoryTransport (so every call goes through the SDK's registration and
// input validation, not a direct handler call).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { getConfigPath } from "../../lib/config/load.js";
import { closeDb } from "../../lib/store/index.js";
import type { Gig } from "../../lib/types.js";
import { createServer } from "../server.js";

/** Call once at a suite's top level: every test gets fresh, empty data and config dirs. */
export function useIsolatedGigradarHome(): void {
  let tmpDataDir: string;
  let tmpConfigDir: string;
  let originalXdgDataHome: string | undefined;
  let originalXdgConfigHome: string | undefined;

  beforeEach(() => {
    tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mcp-test-data-"));
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-mcp-test-config-"));
    originalXdgDataHome = process.env.XDG_DATA_HOME;
    originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_DATA_HOME = tmpDataDir;
    process.env.XDG_CONFIG_HOME = tmpConfigDir;
  });

  afterEach(() => {
    closeDb();
    if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalXdgDataHome;
    if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
    fs.rmSync(tmpConfigDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
}

/**
 * Writes `doc` as config.json directly, the way a user editing the file by
 * hand would: plaintext, bypassing saveConfig()'s raw-secret guard. For
 * tests of how the tools treat a value that got in that way.
 */
export function writeHandEditedConfig(doc: Record<string, unknown>): void {
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(doc), { mode: 0o600 });
}

/** A minimal, ConfigSchema-valid config document (see src/lib/config/schema.ts). */
export function validConfigDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    profile: { name: "Ada", roles: ["Fractional CTO"], skills: ["TypeScript"], timezone: "America/Chicago" },
    groups: [
      {
        id: "g1",
        label: "Group 1",
        needs: {
          engagementProfiles: [
            {
              id: "fractional-contract",
              label: "Fractional/contract",
              types: ["contract", "fractional"],
              minRate: 100,
              highRate: 250,
              maxHours: 20,
              maxHoursAtHighRate: 40,
              rateUnit: "hour",
            },
          ],
          freshStageOnly: false,
          remoteOnly: false,
        },
        rankBuckets: [{ label: "Top" }, { label: "Maybe" }],
      },
    ],
    sources: [],
    // The public research gate (PANT-2754) defaults to "required"; these
    // fixtures test other things. Its own tests turn it back on.
    researchGate: { applicationsMode: "off", fundingOutreachMode: "off" },
    ...overrides,
  };
}

export function makeGig(overrides: Partial<Gig> & { sourceId: string; externalId: string; title: string }): Gig {
  return { url: `https://example.com/${overrides.sourceId}/${overrides.externalId}`, ...overrides };
}

export async function connectedClient(): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = createServer();
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "gigradar-test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

/** Calls a tool on a fresh connected client and closes it. */
export async function callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const { client, close } = await connectedClient();
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await close();
  }
}

/** Parses a successful tool result's single JSON text block. */
export function parseJsonResult(result: ToolResult): unknown {
  expect(result.isError ?? false, errorText(result)).toBe(false);
  const content = result.content as { type: string; text: string }[];
  expect(content).toHaveLength(1);
  return JSON.parse(content[0]?.text ?? "null");
}

/** The text of an error result (asserts it is one). */
export function expectToolError(result: ToolResult): string {
  expect(result.isError).toBe(true);
  return errorText(result);
}

function errorText(result: ToolResult): string {
  const content = (result.content ?? []) as { type: string; text?: string }[];
  return content.map((c) => c.text ?? "").join("\n");
}
