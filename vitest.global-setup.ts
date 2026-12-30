// One folder for everything vitest.setup.ts makes in this run. A test file
// removes its own part when it ends. This removes the rest at the end of the
// run: a file whose tests are all skipped, or that fails to load, runs no hook.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export default function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-test-"));
  process.env.GIGRADAR_TEST_ROOT = root;
  return () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
