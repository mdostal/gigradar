// The dashboard's start hook. tests/e2e/running-programs.spec.ts checks it with a real `next start`.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { register } from "../../../instrumentation.js";
import { listProcessInstances } from "../../store/process-runtime.js";
import { useTempDb } from "../../store/__tests__/apply-store-helpers.js";
import { resetCodeFreshnessCache } from "../code-freshness.js";

const t = useTempDb("instrumentation");
beforeEach(() => {
  resetCodeFreshnessCache();
  vi.stubEnv("GIGRADAR_DB_PATH", String(t.db().prepare("PRAGMA database_list").get()!.file));
});
afterEach(() => {
  resetCodeFreshnessCache();
  vi.unstubAllEnvs();
});

it.each([
  ["a server start", "nodejs", "phase-production-server", ["dashboard"]],
  ["next build", "nodejs", "phase-production-build", []],
  ["the edge runtime", "edge", "phase-production-server", []],
])("%s", async (_name, runtime, phase, roles) => {
  vi.stubEnv("NEXT_RUNTIME", runtime);
  vi.stubEnv("NEXT_PHASE", phase);
  await register();
  expect(listProcessInstances("", { db: t.db() }).map((row) => row.role)).toEqual(roles);
});
