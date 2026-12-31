import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("prints the versioned capability through the documented command without data access", () => {
  const result = spawnSync("npm", ["run", "--silent", "sosia:capabilities"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ keepsCollecting: true, version: 1 });
});

it("an older package without the command fails, so it cannot advertise support", () => {
  const dir = mkdtempSync(join(tmpdir(), "gigradar-old-capability-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "invented-older-gigradar", scripts: {} }));
    const result = spawnSync("npm", ["run", "--silent", "sosia:capabilities"], { cwd: dir, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('"keepsCollecting":true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
