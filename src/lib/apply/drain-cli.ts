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
    else if (arg === "--platform") args.platform = (argv[++i] ?? "").trim();
    else if (arg === "--max") {
      const max = Number(argv[++i]);
      if (!Number.isInteger(max) || max < 1 || max > 200) throw new Error("--max must be a whole number from 1 to 200");
      args.max = max;
    } else throw new Error(`unknown argument "${arg}". Usage: apply:drain --platform <name> [--max <n>] [--headed]`);
  }
  if (!args.platform) throw new Error("--platform is required, e.g. --platform greenhouse");
  return args;
}

async function main(): Promise<void> {
  const args = parseDrainArgs(process.argv.slice(2));
  const parsed = ConfigSchema.safeParse(readRawConfig());
  if (!parsed.success) throw new Error("gigradar config: your saved configuration is incomplete or invalid; check /config first.");
  const config = parsed.data as Config;

  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: !args.headed });
  const context = await browser.newContext();
  try {
    const drained = await drainApplyQueue({
      platform: args.platform,
      config,
      max: args.max,
      lane: `drain-${process.pid}`,
      // Headed: pages stay open so a form that was filled but not sent, or
      // one that needs a person, can be finished by hand.
      openActuator: async () => createPlaywrightActuator((await context.newPage()) as unknown as PageLike, { keepOpen: args.headed }),
    });
    for (const step of drained.steps) {
      console.log(`${step.item.gigKey}: ${step.result.status}${step.result.reasons[0] ? ` (${step.result.reasons[0]})` : ""}`);
    }
    console.log(`stopped: ${drained.stopped.reason} (${drained.stopped.detail})`);
    if (args.headed && drained.steps.some((s) => s.result.status === "filled" || s.result.status === "needs-human")) {
      console.log("Pages that need you are still open. Close the browser window when you are done.");
      await new Promise<void>((resolve) => browser.on("disconnected", () => resolve()));
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e: unknown) => {
    console.error(`apply:drain: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  });
}
