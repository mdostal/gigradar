import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { takeUpdateRequest, UPDATE_REQUEST_FILE, UPDATE_REQUEST_TAKEN_FILE, updateInFlight, writeUpdateRequest } from "../state.js";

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

  it("counts a running update as in flight", () => {
    const dir = root();
    expect(updateInFlight(dir, { status: "running", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00Z", message: "Updating." })).toBe(true);
    expect(updateInFlight(dir, { status: "updated", from: "0.1.0", to: "0.2.0", at: "2026-12-01T10:00:00Z", message: "Updated." })).toBe(false);
  });
});
