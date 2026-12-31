// Keep the full suite as the default. Only this PR entry point filters it.
import { createVitest } from "vitest/node";

const releaseOnly = [
  "guard/__tests__/send-guard.test.ts",
  "src/lib/status/__tests__/process-heartbeat.test.ts",
  "src/lib/outreach/__tests__/conversation.test.ts",
  "src/lib/outreach/__tests__/replies.test.ts",
  "src/lib/profile-ingestion/__tests__/extract.test.ts",
  "src/lib/apply/__tests__/apply-loop.test.ts",
  "src/mcp/__tests__/submit-policy.test.ts",
  "src/lib/apply/__tests__/queue.test.ts",
  "src/lib/apply/engine/__tests__/t3-preview-actuator.test.ts",
  "src/lib/sources/__tests__/import-cli.test.ts",
];

// Match the environment set by the Vitest CLI.
process.env.TEST = process.env.VITEST = "true";
process.env.NODE_ENV ??= "test";
const ctx = await createVitest("test", {
  watch: false,
  passWithNoTests: false,
  changed: process.argv[2] || "origin/dev",
});
try {
  ctx.config.exclude.push(...releaseOnly);
  // Vitest adds setupFiles to the triggers even with an empty config array.
  // Infrastructure edits must not turn a PR into a full release run.
  ctx.config.forceRerunTriggers = [];
  const impacted = await ctx.listFiles();
  ctx.config.changed = false;
  ctx.config.related = undefined;
  if (impacted.length) {
    await ctx.start(impacted.map(([, file]) => file));
  } else {
    console.log("No impacted PR tests found. Running store and config smoke tests.");
    await ctx.start(["src/lib/store", "src/lib/config"]);
  }
} finally {
  await ctx.close();
}
