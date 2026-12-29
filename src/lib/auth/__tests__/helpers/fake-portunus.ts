// A stand-in `portunus` binary for tests: put its directory first on PATH and
// it stores, loads, lists and removes sessions in a folder, with the same
// command shapes and output as portunus 0.32 (`session store|load|list|remove`).
// It never touches the host's own vault.
import fs from "node:fs";
import path from "node:path";

const SCRIPT = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const [, , group, cmd, ...rest] = process.argv;
const store = process.env.FAKE_PORTUNUS_STORE;
fs.appendFileSync(path.join(store, "calls.log"), [group, cmd, ...rest].join(" ") + "\n");
const file = (site, account) => path.join(store, "entries", encodeURIComponent(site) + "__" + encodeURIComponent(account) + ".json");
fs.mkdirSync(path.join(store, "entries"), { recursive: true });
if (group === "--version") { console.log("portunus 0.32.0"); process.exit(0); }
if (group !== "session") process.exit(2);
if (cmd === "store") {
  const [site, account] = rest;
  fs.writeFileSync(file(site, account), JSON.stringify({ site, account, value: JSON.parse(fs.readFileSync(0, "utf8")) }));
  console.log("stored session for " + site + " / " + account);
} else if (cmd === "load") {
  const [site, account] = rest;
  if (!fs.existsSync(file(site, account))) { console.error("portunus: unknown secret: session:" + site + ":" + account); process.exit(1); }
  const entry = JSON.parse(fs.readFileSync(file(site, account), "utf8"));
  const out = path.join(store, "load-" + process.pid + ".json");
  fs.writeFileSync(out, JSON.stringify({ schema: "portunus.session.v1", namespace: { site, account }, ttl: { expires_at: null }, session: entry.value }), { mode: 0o600 });
  console.log(out);
} else if (cmd === "list") {
  const entries = fs.readdirSync(path.join(store, "entries")).map((f) => JSON.parse(fs.readFileSync(path.join(store, "entries", f), "utf8")));
  console.log(JSON.stringify(entries.map((e) => ({ schema: "portunus.session.v1", namespace: { account: e.account, site: e.site } }))));
} else if (cmd === "remove") {
  const [site, account] = rest;
  if (!fs.existsSync(file(site, account))) { console.error("portunus: no such session: " + site + " / " + account); process.exit(1); }
  fs.rmSync(file(site, account));
  console.log("removed session for " + site + " / " + account);
} else process.exit(2);
`;

export interface FakePortunus {
  /** The directory to put on PATH. */
  binDir: string;
  /** Every stored entry as `site account`, sorted. */
  entries(): string[];
  /** Every call as its argv joined by spaces. */
  calls(): string[];
}

/** Writes the fake binary under `root`. Set `FAKE_PORTUNUS_STORE` and `PATH` with {@link fakePortunusEnv}. */
export function installFakePortunus(root: string): FakePortunus {
  const binDir = path.join(root, "fake-bin");
  const store = path.join(root, "fake-portunus-store");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(store, "entries"), { recursive: true });
  fs.writeFileSync(path.join(store, "calls.log"), "");
  fs.writeFileSync(path.join(binDir, "portunus"), `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  return {
    binDir,
    entries: () =>
      fs.readdirSync(path.join(store, "entries"))
        .map((f) => JSON.parse(fs.readFileSync(path.join(store, "entries", f), "utf8")) as { site: string; account: string })
        .map((e) => `${e.site} ${e.account}`)
        .sort(),
    calls: () => fs.readFileSync(path.join(store, "calls.log"), "utf8").split("\n").filter(Boolean),
  };
}

export function fakePortunusEnv(fake: FakePortunus): Record<string, string> {
  return { PATH: fake.binDir, FAKE_PORTUNUS_STORE: path.join(path.dirname(fake.binDir), "fake-portunus-store") };
}
