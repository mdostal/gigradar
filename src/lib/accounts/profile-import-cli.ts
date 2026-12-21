import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { importProfileSnapshot, ImportProfileInputSchema } from "./import-profile.js";

const usage = "Usage: npm run profiles:import -- --account <id> (--snapshot <file|-> | --html <file|-> | --fetch-website) [--view public|preview|client|editor|pro] [--url <url>] [--taken-at <ISO>]";

export async function runProfileImportCli(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      account: { type: "string" },
      snapshot: { type: "string" },
      html: { type: "string" },
      "fetch-website": { type: "boolean" },
      "taken-at": { type: "string" },
      view: { type: "string" },
      url: { type: "string" },
    },
  });
  const modes = [values.snapshot, values.html, values["fetch-website"]];
  if (!values.account || modes.filter((value) => value !== undefined).length !== 1) throw new Error(usage);
  const read = (file: string) => readFileSync(file === "-" ? 0 : file, "utf8");
  const input = ImportProfileInputSchema.parse({
    accountId: values.account,
    snapshot: values.snapshot === undefined ? undefined : JSON.parse(read(values.snapshot)),
    html: values.html === undefined ? undefined : read(values.html),
    fetchWebsite: values["fetch-website"],
    takenAt: values["taken-at"],
    view: values.view,
    url: values.url,
  });
  return importProfileSnapshot(input);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    console.log(JSON.stringify(await runProfileImportCli(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(`profiles:import: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
