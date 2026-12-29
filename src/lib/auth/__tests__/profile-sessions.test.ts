// Search profiles (#660): a sign-in or mail token kept in Portunus or Pantheon
// belongs to one person. The owner keeps the keys an install already has;
// every other profile gets its own, so two people signed in to the same
// source never read or overwrite each other's. Local session files are
// covered in src/lib/profiles/__tests__/profiles.test.ts. All values here
// are invented fixtures; Portunus is a stand-in binary, never the host's.
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StorageState } from "../browser-session.js";
import { loadTokenSet, storeTokenSet, type OAuthProvider, type OAuthTokenSet } from "../oauth2.js";
import { checkSessionReadiness } from "../session-readiness.js";
import {
  pantheonProjectTagFor,
  portunusAccountFor,
  PORTUNUS_SESSION_ACCOUNT,
  removePortunusEntriesForProfile,
} from "../session-backend.js";
import { openSessionBackend } from "../session-store.js";
import { DEFAULT_PROFILE_ID, runInProfile } from "../../store/profile-context.js";
import { fakePortunusEnv, installFakePortunus, type FakePortunus } from "./helpers/fake-portunus.js";

const FRIEND = "kim-fixture";
const FRIEND_ACCOUNT = "gigradar-profile-kim-fixture";

function stateWith(value: string): StorageState {
  return {
    cookies: [{ name: "sid", value, domain: ".gofractional.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
    origins: [],
  };
}
const ownerState = stateWith("owner-fixture-session");
const friendState = stateWith("friend-fixture-session");

const provider = { id: "fixtureprov" } as OAuthProvider;
const tokens = (accessToken: string): OAuthTokenSet => ({ accessToken, refreshToken: `${accessToken}-refresh`, expiresAt: Date.now() + 3_600_000, scope: "mail" });

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-profile-sessions-"));
  vi.stubEnv("XDG_DATA_HOME", path.join(directory, "data"));
  vi.stubEnv("XDG_CONFIG_HOME", path.join(directory, "config"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("vault keys per search profile", () => {
  it("keeps the owner's keys and gives every other profile its own", () => {
    expect(portunusAccountFor()).toBe(PORTUNUS_SESSION_ACCOUNT);
    expect(portunusAccountFor(DEFAULT_PROFILE_ID)).toBe("gigradar");
    expect(runInProfile(FRIEND, () => portunusAccountFor())).toBe(FRIEND_ACCOUNT);
    expect(pantheonProjectTagFor()).toBe("gigradar");
    expect(runInProfile(FRIEND, () => pantheonProjectTagFor())).toBe("gigradar-profile-kim-fixture");
    expect(() => portunusAccountFor("../owner")).toThrow(/not valid/);
  });
});

describe("portunus session backend", () => {
  let fake: FakePortunus;
  beforeEach(() => {
    fake = installFakePortunus(directory);
    for (const [k, v] of Object.entries(fakePortunusEnv(fake))) vi.stubEnv(k, v);
  });

  it("stores and loads each person's sign-in under their own account", async () => {
    await openSessionBackend("gofractional", "portunus").write(ownerState);
    await runInProfile(FRIEND, () => openSessionBackend("gofractional", "portunus").write(friendState));

    expect(fake.entries()).toEqual(["gofractional gigradar", `gofractional ${FRIEND_ACCOUNT}`]);
    await expect(openSessionBackend("gofractional", "portunus").read()).resolves.toEqual(ownerState);
    await expect(runInProfile(FRIEND, () => openSessionBackend("gofractional", "portunus").read())).resolves.toEqual(friendState);
  });

  it("never falls back to the owner's sign-in for a profile that has none", async () => {
    await openSessionBackend("gofractional", "portunus").write(ownerState);
    const cfg = { id: "gofractional", enabled: true, settings: { sessionBackend: "portunus" } };

    await expect(runInProfile(FRIEND, () => openSessionBackend("gofractional", "portunus").read())).rejects.toThrow(/unknown secret/);
    await expect(checkSessionReadiness(cfg)).resolves.toBe("connected");
    await expect(runInProfile(FRIEND, () => checkSessionReadiness(cfg))).resolves.toBe("needs-login");
    expect(fake.calls()).toContain(`session load gofractional ${FRIEND_ACCOUNT}`);
  });

  it("keeps the backend on the profile it was opened for", async () => {
    const friendBackend = runInProfile(FRIEND, () => openSessionBackend("gofractional", "portunus"));
    await friendBackend.write(friendState);
    expect(fake.entries()).toEqual([`gofractional ${FRIEND_ACCOUNT}`]);
  });

  it("stores and loads each person's mail token under their own account", async () => {
    await storeTokenSet(provider, "fixture-mail", tokens("owner-fixture-token"), "portunus");
    await runInProfile(FRIEND, () => storeTokenSet(provider, "fixture-mail", tokens("friend-fixture-token"), "portunus"));

    expect(fake.entries()).toEqual(["oauth-fixtureprov-fixture-mail gigradar", `oauth-fixtureprov-fixture-mail ${FRIEND_ACCOUNT}`]);
    expect((await loadTokenSet(provider, "fixture-mail", "portunus")).accessToken).toBe("owner-fixture-token");
    expect((await runInProfile(FRIEND, () => loadTokenSet(provider, "fixture-mail", "portunus"))).accessToken).toBe("friend-fixture-token");
  });

  it("removes only the removed profile's entries", async () => {
    await openSessionBackend("gofractional", "portunus").write(ownerState);
    await storeTokenSet(provider, "fixture-mail", tokens("owner-fixture-token"), "portunus");
    await runInProfile(FRIEND, async () => {
      await openSessionBackend("gofractional", "portunus").write(friendState);
      await storeTokenSet(provider, "fixture-mail", tokens("friend-fixture-token"), "portunus");
    });
    await runInProfile("other-fixture", () => openSessionBackend("gofractional", "portunus").write(friendState));

    expect(removePortunusEntriesForProfile(FRIEND).sort()).toEqual(["gofractional", "oauth-fixtureprov-fixture-mail"]);
    expect(fake.entries()).toEqual([
      "gofractional gigradar",
      "gofractional gigradar-profile-other-fixture",
      "oauth-fixtureprov-fixture-mail gigradar",
    ]);
    expect(removePortunusEntriesForProfile(FRIEND)).toEqual([]);
    expect(() => removePortunusEntriesForProfile(DEFAULT_PROFILE_ID)).toThrow(/never removed/);
  });
});

it("treats a missing portunus binary as nothing to remove", () => {
  vi.stubEnv("PATH", path.join(directory, "no-host-binaries"));
  expect(removePortunusEntriesForProfile(FRIEND)).toEqual([]);
});

describe("pantheon session backend", () => {
  let requests: Array<{ tags: string }>;
  beforeEach(async () => {
    const shared = path.join(directory, "shared");
    fs.mkdirSync(shared);
    vi.stubEnv("PANTHEON_SECRETS_SHARED_DIR", shared);
    vi.stubEnv("PATH", path.join(directory, "no-host-binaries"));
    requests = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      const state = body.tags.includes("project=gigradar-profile-") ? friendState : ownerState;
      fs.writeFileSync(body.path, `${body.key}=${JSON.stringify(state)}\n`, { mode: 0o600 });
      res.writeHead(200).end();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    vi.stubEnv("PANTHEON_CORE_API_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("asks for each person's own vault entry", async () => {
    await expect(openSessionBackend("gofractional", "pantheon").read()).resolves.toEqual(ownerState);
    await expect(runInProfile(FRIEND, () => openSessionBackend("gofractional", "pantheon").read())).resolves.toEqual(friendState);
    expect(requests.map((r) => r.tags)).toEqual([
      "provider=gofractional,kind=browser-session,project=gigradar",
      "provider=gofractional,kind=browser-session,project=gigradar-profile-kim-fixture",
    ]);
  });
});
