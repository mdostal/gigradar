// Keep the full suite as the default. Only this PR entry point filters it.
import { releaseOnly, selectTests } from "./test-policy.mjs";
import { createVitest } from "vitest/node";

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
  const specs = await ctx.listFiles();
  const impacted = selectTests(
    specs.map((spec) => spec.moduleId), ctx.config.related, ctx.server.moduleGraph, ctx.config.root,
  );
  ctx.config.changed = false;
  ctx.config.related = undefined;
  if (impacted.length) {
    console.log("Impacted PR files", impacted.length);
    await ctx.start(impacted);
  } else {
    console.log("No impacted PR tests found. Running store and config smoke tests.");
    await ctx.start(["src/lib/store", "src/lib/config"]);
  }
} finally {
  await ctx.close();
}
