// The release-contract guard (#667): a change that removes or renames a
// config key or MCP tool, or writes a schema the previous release cannot
// open, must mark the pending release breaking. To record the contract at a
// release cut: UPDATE_RELEASE_CONTRACT=1 npx vitest run src/mcp/__tests__/release-contract.test.ts
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { ConfigObjectSchema } from "../../lib/config/schema.js";
import { openIsolatedDb } from "../../lib/store/db.js";
import { STORE_SCHEMA, readStoreTables } from "../../lib/store/schema-version.js";
import { configKeyPaths, contractBreaks, type PendingRelease, type ReleaseContract } from "../../lib/update/contract.js";
import { connectedClient, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

const CONTRACT_URL = new URL("../../../release/contract.json", import.meta.url);
const PENDING_URL = new URL("../../../release/pending.json", import.meta.url);

async function currentContract(): Promise<ReleaseContract> {
  const { client, close } = await connectedClient();
  try {
    const { tools } = await client.listTools();
    const db = openIsolatedDb();
    const storeTables = readStoreTables(db);
    db.close();
    return {
      storeSchema: { ...STORE_SCHEMA },
      storeTables,
      configKeys: configKeyPaths(ConfigObjectSchema),
      mcpTools: tools.map((tool) => tool.name).sort(),
    };
  } finally {
    await close();
  }
}

describe("release contract", () => {
  it("marks the pending release breaking when the code breaks the last release's contract", async () => {
    const current = await currentContract();
    if (process.env.UPDATE_RELEASE_CONTRACT === "1") {
      // One line per column keeps the file reviewable.
      const text = JSON.stringify(current, null, 2).replace(/\{\s+("name": "[^"]*"),\s+("required": (?:true|false))\s+\}/g, "{ $1, $2 }");
      fs.writeFileSync(CONTRACT_URL, `${text}\n`);
    }
    const previous = JSON.parse(fs.readFileSync(CONTRACT_URL, "utf8")) as ReleaseContract;
    const pending = JSON.parse(fs.readFileSync(PENDING_URL, "utf8")) as PendingRelease;
    const breaks = contractBreaks(previous, current);
    if (pending.kind !== "breaking") {
      expect(breaks, "This change breaks installs on the last release. Set release/pending.json kind to \"breaking\" and say what stops working in its notes.").toEqual([]);
    } else {
      expect(pending.notes.trim(), "A breaking release says what stops working.").not.toBe("");
    }
    if (breaks.some((line) => line.startsWith("store "))) {
      expect(current.storeSchema.oldestReader, "The last release cannot write this store. Raise STORE_SCHEMA.oldestReader in src/lib/store/schema-version.ts.").toBeGreaterThan(previous.storeSchema.version);
    }
    if (current.storeSchema.oldestReader > previous.storeSchema.version) {
      expect(pending.dataReversible, "The previous release cannot open this schema, so the data cannot go back without the snapshot.").toBe(false);
    }
  });
});
