import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GET } from "../../src/app/api/import-status/route";

it("publishes the last successful pair and preserves it if either import fails", async () => {
  const root = mkdtempSync(join(tmpdir(), "gigradar-import-"));
  const stamp = join(root, "last-import");
  const log = join(root, "log");
  const queue = join(root, "queue");
  const applications = join(root, "applications");
  const run = () => spawnSync("bash", ["deploy/systemd/import.sh"], {
    env: {
      ...process.env,
      IMPORT_TEST_LOG: log,
      GIGRADAR_LINKEDIN_IMPORT: queue,
      GIGRADAR_APPLICATIONS_IMPORT: applications,
    },
    encoding: "utf8",
  });

  vi.stubEnv("GIGRADAR_IMPORT_STAMP", stamp);
  try {
    expect(await (await GET()).json()).toEqual({ lastSyncedAt: null });
    writeFileSync(queue, '#!/bin/bash\necho queue >> "$IMPORT_TEST_LOG"\n', { mode: 0o700 });
    writeFileSync(applications, '#!/bin/bash\necho applications >> "$IMPORT_TEST_LOG"\n', { mode: 0o700 });
    const first = run();
    expect(first.status, first.stderr).toBe(0);
    const successful = await (await GET()).json();
    expect(successful.lastSyncedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    // Use a fixed older timestamp so an accidental same-second rewrite also fails the assertion.
    const previous = "2026-01-01T00:00:00Z";
    writeFileSync(stamp, previous);
    writeFileSync(queue, "#!/bin/bash\nexit 42\n");
    expect(run().status).toBe(1);
    expect(await (await GET()).json()).toEqual({ lastSyncedAt: previous });
    writeFileSync(queue, '#!/bin/bash\necho queue >> "$IMPORT_TEST_LOG"\n');
    writeFileSync(applications, "#!/bin/bash\nexit 42\n");
    expect(run().status).toBe(1);
    expect(await (await GET()).json()).toEqual({ lastSyncedAt: previous });
    expect(readFileSync(log, "utf8")).toBe("queue\napplications\napplications\nqueue\n");
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
