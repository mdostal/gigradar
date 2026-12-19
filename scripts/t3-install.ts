// `npm run t3:install [-- --write] [--settings <path>] [--data-home <dir>] [--config-home <dir>]`
//
// Registers gigradar with T3 Code for every agent T3 runs (PANT-2014): adds
// the `gigradar` entry from t3/gigradar-plugin.json to T3's settings.json.
// Without --write it only prints what it would write. With --write it keeps
// a copy of the old file next to it first. Then run "Restart agent session"
// in T3.
import fs from "node:fs";
import { pageConfig } from "./t3-page.js";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { currentConfigHome, currentDataHome, defaultT3SettingsPath, mergeT3Settings, readT3PluginManifest, t3ServerEntry } from "../src/lib/t3/plugin.js";

export interface InstallArgs {
  write: boolean;
  settings: string;
  dataHome: string;
  configHome?: string;
}

export function parseInstallArgs(argv: string[]): InstallArgs {
  const configHome = currentConfigHome();
  const args: InstallArgs = {
    write: false,
    settings: defaultT3SettingsPath(),
    dataHome: currentDataHome(),
    ...(configHome ? { configHome } : {}),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${arg} needs a path`);
      return path.resolve(v);
    };
    if (arg === "--write") args.write = true;
    else if (arg === "--settings") args.settings = value();
    else if (arg === "--data-home") args.dataHome = value();
    else if (arg === "--config-home") args.configHome = value();
    else throw new Error(`unknown argument "${arg}". Usage: t3:install [--write] [--settings <path>] [--data-home <dir>] [--config-home <dir>]`);
  }
  return args;
}

function main(): void {
  const args = parseInstallArgs(process.argv.slice(2));
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = readT3PluginManifest(repo);
  const entry = t3ServerEntry(manifest, { repo, dataHome: args.dataHome, configHome: args.configHome });
  const existing = fs.existsSync(args.settings) ? fs.readFileSync(args.settings, "utf8") : undefined;
  const merged = mergeT3Settings(existing, manifest.name, entry);

  const project = path.join(repo, "t3.json");
  const page = pageConfig(fs.readFileSync(project, "utf8"), process.env.GIGRADAR_PORT);
  console.log(`Open this project in T3 and run GigRadar for the side tab at ${page.previewUrl}`);
  if (page.changed) {
    if (args.write) fs.writeFileSync(project, page.text);
    console.log(args.write ? "Updated t3.json. Reload the project." : "Dry run. Use --write to update t3.json.");
    if (args.write && page.port !== "3000") {
      console.log("t3.json now differs from git; scripts/update.sh refuses to update until you reset it with GIGRADAR_PORT=3000.");
    }
  }
  console.log(`T3 settings: ${args.settings}`);
  console.log(`mcpServers.${manifest.name} = ${JSON.stringify(entry, null, 2)}`);
  if (!merged.changed) {
    console.log("MCP server already registered.");
    return;
  }
  if (!args.write) {
    console.log("Dry run: nothing written. Run again with --write to register gigradar with T3.");
    return;
  }
  fs.mkdirSync(path.dirname(args.settings), { recursive: true });
  if (existing !== undefined) fs.copyFileSync(args.settings, `${args.settings}.gigradar-backup`);
  const temp = `${args.settings}.gigradar-tmp`;
  fs.writeFileSync(temp, merged.text);
  fs.renameSync(temp, args.settings);
  console.log(`Written${existing !== undefined ? ` (the old file is at ${args.settings}.gigradar-backup)` : ""}. In T3, run "Restart agent session" so agents load gigradar.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}
