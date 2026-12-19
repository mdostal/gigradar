import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { importPlatformCapture, platformWatchHistory, platformWatchPlan, WatchPageInput } from "./platform-watch.js";

async function main() {
  const { values, positionals: [mode] } = parseArgs({
    allowPositionals: true,
    options: {
      account: { type: "string" },
      kind: { type: "string" },
      url: { type: "string" },
      items: { type: "string" },
      html: { type: "string" },
      "taken-at": { type: "string" },
    },
  });
  const accountId = values.account;
  if (!accountId || !mode || !["plan", "extractor", "import", "history"].includes(mode)) {
    throw new Error("Usage: platform-watch <plan|extractor|import|history> --account <id> [--kind <kind> --url <url>] [--items <file|-> | --html <file|->] [--taken-at <ISO>]");
  }
  if (mode === "plan") return platformWatchPlan(accountId);
  if (mode === "history") return platformWatchHistory(accountId);
  const page = WatchPageInput.parse({ kind: values.kind, url: values.url });
  if (mode === "extractor") return platformWatchPlan(accountId, page).extractorScript;

  if ((values.items === undefined) === (values.html === undefined)) {
    throw new Error("Give one of --items or --html.");
  }
  const read = (path: string) => readFileSync(path === "-" ? 0 : path, "utf8");
  return importPlatformCapture({
    accountId,
    ...page,
    takenAt: values["taken-at"],
    items: values.items === undefined ? undefined : JSON.parse(read(values.items)),
    html: values.html === undefined ? undefined : read(values.html),
  });
}

main().then((result) => {
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
