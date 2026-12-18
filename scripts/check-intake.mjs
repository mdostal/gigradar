// Opt-in integration smoke test with sibling source checkouts, no live credentials.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { intakeClientOptions } from "../plugins/mnemosyne/cardea.mjs";

function sibling(name, file) {
  if (!process.env[name]) throw new Error("Set " + name);
  return import(pathToFileURL(path.resolve(process.env[name], file)).href);
}

const home = mkdtempSync(path.join(tmpdir(), "gigradar-intake-"));
Object.assign(process.env, {
  XDG_DATA_HOME: home, GIGRADAR_DB_PATH: path.join(home, "test.db"),
  MNEMOSYNE_HOME: home, MNEMOSYNE_VECTOR_BACKEND: "embedded",
  MNEMOSYNE_EMBEDDING_PROVIDER: "none", MNEMOSYNE_NOTES_DIR: path.join(home, "notes"),
  SWARM_MEMORY_CONFIG: path.join(home, "config.toml"), SWARM_MEMORY_GRAPH_DB: path.join(home, "graph.sqlite"),
});
let server;
try {
  writeFileSync(process.env.SWARM_MEMORY_CONFIG, '[scopes]\n"gigradar:scam-forensics" = "intake"\n');
  const { createMnemosyneServer } = await sibling("MNEMOSYNE_CHECKOUT", "src/server.mjs");
  const { createMnemosyneHttpClient } = await sibling("CARDEA_CHECKOUT", "apps/receptionist/src/adapters/memory/mnemosyne/client.ts");
  const { layerMemory } = await import("../src/lib/memory/layers.ts");
  server = createMnemosyneServer({ apiToken: "read-test", adminToken: "write-test", openRemember: false });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const intakeUrl = "http://127.0.0.1:" + server.address().port;
  const memory = layerMemory({
    config: {
      backend: "mnemosyne", plugin: path.resolve("plugins/mnemosyne/index.mjs"),
      settings: { intakeUrl, intakeToken: "read-test", intakeWriteToken: "write-test" },
    },
    raise: issue => console.error(issue),
  });
  const result = await memory.remember("scam-forensics", "Cobalt wire request", true);
  assert.deepEqual(result, { backend: "mnemosyne", fellBack: false });
  const client = createMnemosyneHttpClient(intakeClientOptions(intakeUrl, "read-test"));
  const hits = await client.searchNodes("Cobalt", { kinds: ["scam-forensics"] });
  assert.equal(hits.length, 1);
  assert.match(hits[0].node.body, /Cobalt wire request/);
  assert.equal(hits[0].node.provenance, "external");
  assert.deepEqual(await client.searchNodes("Cobalt", { kinds: ["career"] }), []);
  await client.close();
  console.log("Cardea retrieved one verified incident and zero career hits");
} finally {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  rmSync(home, { force: true, recursive: true });
}
