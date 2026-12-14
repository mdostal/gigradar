// `npm run apply:drain -- --platform greenhouse [--max 10] [--headed]`
//
// Drains the apply queue for one platform with a real browser. Every send
// goes through the submit policy (evaluateAutoFire(), inside
// runNextApplication()); this file only opens pages and prints what
// happened. Status lines carry gig keys, statuses and reasons, never an
// answer's value.
//
// The config is read unresolved (readRawConfig() + ConfigSchema): the loop
// needs the profile, the apply profile, the submit policy and the queue
// limits, none of which is a secret.
import { pathToFileURL } from "node:url";
import { ConfigSchema } from "../config/schema.js";
import { readRawConfig } from "../config/save.js";
import { createResumeFileResolver } from "../documents/resume-temp-file.js";
import type { Config } from "../types.js";
import { drainApplyQueue } from "./apply-loop.js";
import { createPlaywrightActuator, type PageLike } from "./engine/playwright-actuator.js";

export interface DrainArgs {
  platform: string;
  max: number;
  headed: boolean;
}

export function parseDrainArgs(argv: string[]): DrainArgs {
  const args: DrainArgs = { platform: "", max: 10, headed: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--headed") args.headed = true;
    else if (arg === "--platform") {
      const platform = (argv[++i] ?? "").trim();
      if (!platform || platform.startsWith("--")) throw new Error("--platform needs a name, e.g. --platform greenhouse");
      args.platform = platform;
    }
    else if (arg === "--max") {
      const max = Number(argv[++i]);
      if (!Number.isInteger(max) || max < 1 || max > 200) throw new Error("--max must be a whole number from 1 to 200");
      args.max = max;
    } else throw new Error(`unknown argument "${arg}". Usage: apply:drain --platform <name> [--max <n>] [--headed]`);
  }
  if (!args.platform) throw new Error("--platform is required, e.g. --platform greenhouse");
  return args;
}

function readConfig(): Config {
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) throw new Error("gigradar config: your saved configuration is incomplete or invalid; check /config first.");
  return parsed.data as Config;
}

async function main(): Promise<void> {
  const args = parseDrainArgs(process.argv.slice(2));
  readConfig(); // fail before a browser opens if the config is unusable

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: !args.headed });
  const fileResolver = createResumeFileResolver({ getConfig: readConfig });
  try {
    const context = await browser.newContext();
    const drained = await drainApplyQueue({
      platform: args.platform,
      // Re-read for every item: the kill switch or a policy change reaches a running drain at once.
      config: readConfig,
      max: args.max,
      lane: `drain-${process.pid}-${Date.now()}`,
      // Headed: pages stay open so a form that was filled but not sent, or
      // one that needs a person, can be finished by hand.
      openActuator: async () =>
        createPlaywrightActuator((await context.newPage()) as unknown as PageLike, {
          keepOpen: args.headed,
          resolveFile: fileResolver.resolveFile,
        }),
      // A CAPTCHA, Cloudflare check or emailed code is never answered by
      // gigradar (PANT-1867). Headed, the filled page is handed to the
      // person as it stands; headless, the item parks and the issue's
      // co-pilot reopens it in a real browser.
      handOff: () => args.headed,
      onStep: (step) => {
        console.log(`${step.item.gigKey}: ${step.result.status}${step.result.reasons[0] ? ` (${step.result.reasons[0]})` : ""}`);
      },
    });
    console.log(`stopped: ${drained.stopped.reason} (${drained.stopped.detail})`);
    if (args.headed && drained.steps.some((s) => s.result.status === "filled" || s.result.status === "needs-human")) {
      console.log("Pages that need you are still open. If you send one by hand, mark it sent on the /apply page so it is not sent again. Close the browser window when you are done.");
      await new Promise<void>((resolve) => browser.on("disconnected", () => resolve()));
    }
  } finally {
    fileResolver.dispose();
    await browser.close().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e: unknown) => {
    console.error(`apply:drain: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
