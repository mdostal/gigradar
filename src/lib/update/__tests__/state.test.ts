import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readUpdateState, takeUpdateRequest, UPDATE_STATE_FILE, UPDATE_REQUEST_FILE, UPDATE_REQUEST_TAKEN_FILE, updateInFlight, writeUpdateRequest } from "../state.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-update-state-"));
  dirs.push(dir);
  return dir;
}

const request = { action: "update" as const, target: "0.2.0", confirmBreaking: false, requestedAt: "2026-12-01T10:00:00Z" };

describe("update requests", () => {
  it("runs a request once and refuses a second while one waits", () => {
    const dir = root();
    writeUpdateRequest(dir, request);
    expect(() => writeUpdateRequest(dir, request)).toThrow(/already waiting/);
    expect(updateInFlight(dir, null)).toBe(true);
    expect(takeUpdateRequest(dir)).toEqual({ request });
    expect(takeUpdateRequest(dir)).toBeNull();
    expect(updateInFlight(dir, null)).toBe(false);
  });

  it("takes the request the unit moved aside", () => {
    const dir = root();
    writeUpdateRequest(dir, request);
    fs.renameSync(path.join(dir, UPDATE_REQUEST_FILE), path.join(dir, UPDATE_REQUEST_TAKEN_FILE));
    expect(() => writeUpdateRequest(dir, request)).toThrow(/already waiting/);
    expect(takeUpdateRequest(dir)).toEqual({ request });
    expect(fs.existsSync(path.join(dir, UPDATE_REQUEST_TAKEN_FILE))).toBe(false);
  });

  it("reports a request that does not parse instead of updating to the newest", () => {
    const dir = root();
    fs.writeFileSync(path.join(dir, UPDATE_REQUEST_FILE), "{ not json");
    expect(takeUpdateRequest(dir)).toEqual({ invalid: true });
    fs.writeFileSync(path.join(dir, UPDATE_REQUEST_FILE), JSON.stringify({ action: "delete-everything", requestedAt: "x" }));
    expect(takeUpdateRequest(dir)).toEqual({ invalid: true });
  });

  it("refuses a target that is not a plain version, on the way in and on the way out", () => {
    const dir = root();
    expect(() => writeUpdateRequest(dir, { ...request, target: "0.2.0/../../data" })).toThrow();
    expect(fs.existsSync(path.join(dir, UPDATE_REQUEST_FILE))).toBe(false);
    fs.writeFileSync(path.join(dir, UPDATE_REQUEST_FILE), JSON.stringify({ ...request, target: "0.2.0/../../data" }));
    expect(takeUpdateRequest(dir)).toEqual({ invalid: true });
  });

  it("refuses a request while an update runs, and treats a run the updater never finished as failed", () => {
    const dir = root();
    const running = { status: "running" as const, from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00Z", message: "Updating." };
    expect(() => writeUpdateRequest(dir, request, running)).toThrow(/already waiting or running/);
    fs.writeFileSync(path.join(dir, UPDATE_STATE_FILE), JSON.stringify(running));
    expect(readUpdateState(dir, new Date("2026-12-01T11:00:00Z"))?.status).toBe("running");
    const left = readUpdateState(dir, new Date("2026-12-01T14:00:00Z"));
    expect(left?.status).toBe("failed");
    expect(updateInFlight(dir, left)).toBe(false);
    writeUpdateRequest(dir, request, left);
    expect(fs.existsSync(path.join(dir, UPDATE_REQUEST_FILE))).toBe(true);
  });

  it("counts a running update as in flight", () => {
    const dir = root();
    expect(updateInFlight(dir, { status: "running", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00Z", message: "Updating." })).toBe(true);
    expect(updateInFlight(dir, { status: "updated", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00Z", message: "Updated." })).toBe(false);
  });
});
