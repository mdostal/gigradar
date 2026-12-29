import { describe, expect, it } from "vitest";
import type { StorageState } from "../../auth/browser-session.js";
import type { SessionBackend, SessionBackendId } from "../../auth/session-backend.js";
import { moveSession, sameSession, sessionPlacements, sourcesOnPortunus, type MoveDeps, type SessionProbe } from "../portunus.js";

const noVault: SessionProbe = { vaultIds: () => [], localExists: () => false };

// Invented fixtures only: an example board and a fake cookie.
const session: StorageState = {
  cookies: [{ name: "sid", value: "fake-cookie-value", domain: ".board.example.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }],
  origins: [],
} as StorageState;

function world(opts: { backend?: string; local?: StorageState | null; portunus?: StorageState | null; corruptCopy?: boolean; failWrite?: boolean; failSave?: boolean; vault?: string[]; sources?: Record<string, unknown>[] } = {}) {
  const stores: Record<string, StorageState | null> = { local: opts.local === undefined ? session : opts.local, portunus: opts.portunus ?? null };
  let config: Record<string, unknown> = {
    sources: opts.sources ?? [
      { id: "exampleboard", enabled: true, settings: { sessionStatePath: "/tmp/example-session.json", ...(opts.backend ? { sessionBackend: opts.backend } : {}) } },
      { id: "otherboard", enabled: true, settings: {} },
    ],
  };
  const saves: Record<string, unknown>[] = [];
  const deps: MoveDeps = {
    readConfig: () => config,
    saveConfig: (edits) => {
      if (opts.failSave) return { ok: false, error: "validation failed" };
      saves.push(edits);
      config = { ...config, ...edits };
      return { ok: true };
    },
    open: (_id: string, backend: SessionBackendId): SessionBackend => ({
      read: async () => {
        const value = stores[backend];
        if (!value) throw new Error(`secret text ${backend}`);
        return opts.corruptCopy && backend !== (opts.backend ?? "local") ? { ...value, cookies: [] } : value;
      },
      write: async (value) => {
        if (opts.failWrite) throw new Error("fake-cookie-value leaked in error");
        stores[backend] = value;
      },
    }),
    probe: { vaultIds: () => opts.vault ?? [], localExists: () => false },
  };
  return { deps, stores, saves, config: () => config };
}

const backendOf = (config: Record<string, unknown>, id: string) =>
  ((config.sources as { id: string; settings: Record<string, unknown> }[]).find((s) => s.id === id)!.settings.sessionBackend);

describe("moving a session to Portunus (PANT-3931)", () => {
  it("copies, checks the copy, then switches the source", async () => {
    const w = world();
    const result = await moveSession("exampleboard", "portunus", w.deps);
    expect(result).toMatchObject({ ok: true, moved: true });
    expect(w.stores.portunus).toEqual(session);
    expect(backendOf(w.config(), "exampleboard")).toBe("portunus");
    expect(backendOf(w.config(), "otherboard")).toBeUndefined();
  });

  it("moves back to the local vault and writes local out", async () => {
    const w = world({ backend: "portunus", portunus: session, local: null });
    const result = await moveSession("exampleboard", "local", w.deps);
    expect(result).toMatchObject({ ok: true, moved: true });
    expect(w.stores.local).toEqual(session);
    expect(backendOf(w.config(), "exampleboard")).toBe("local");
    const settings = (w.config().sources as { settings: Record<string, unknown> }[])[0]!.settings;
    expect(settings.sessionStatePath).toBe("/tmp/example-session.json");
  });

  it("leaves config untouched when the copy reads back different", async () => {
    const w = world({ corruptCopy: true });
    const result = await moveSession("exampleboard", "portunus", w.deps);
    expect(result.ok).toBe(false);
    expect(w.saves).toEqual([]);
    expect(backendOf(w.config(), "exampleboard")).toBeUndefined();
  });

  it("leaves config untouched, and keeps backend error text out, when the write fails", async () => {
    const w = world({ failWrite: true });
    const result = await moveSession("exampleboard", "portunus", w.deps);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("fake-cookie-value");
    expect(w.saves).toEqual([]);
  });

  it("says so when there is no session to move", async () => {
    const w = world({ local: null });
    const result = await moveSession("exampleboard", "portunus", w.deps);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("secret text");
  });

  it("does nothing for a source already there, and refuses an unknown source", async () => {
    expect(await moveSession("exampleboard", "local", world().deps)).toMatchObject({ ok: true, moved: false });
    expect(await moveSession("nosuchboard", "portunus", world().deps)).toMatchObject({ ok: false });
  });

  it("does not move a session held by the read-only Pantheon vault", async () => {
    expect(await moveSession("exampleboard", "local", world({ backend: "pantheon" }).deps)).toMatchObject({ ok: false });
  });

  it("reports a failed save", async () => {
    expect(await moveSession("exampleboard", "portunus", world({ failSave: true }).deps)).toMatchObject({ ok: false });
  });

  it("lists sources on Portunus, so switching it off can be refused", () => {
    const raw = { sources: [
      { id: "a", enabled: true, settings: { sessionBackend: "portunus" } },
      { id: "b", enabled: true, settings: {} },
      { id: "c", enabled: true, settings: { sessionBackend: "bogus" } },
    ] };
    expect(sourcesOnPortunus(raw, noVault)).toEqual(["a"]);
    expect(sessionPlacements(raw, noVault)).toEqual(expect.arrayContaining([
      { sourceId: "a", backend: "portunus" },
      { sourceId: "c", backend: "unknown" },
    ]));
    expect(sourcesOnPortunus({}, noVault)).toEqual([]);
  });

  it("counts a disabled source on Portunus, so it can still be moved back", () => {
    const raw = { sources: [{ id: "a", enabled: false, settings: { sessionBackend: "portunus" } }] };
    expect(sessionPlacements(raw, noVault)).toEqual([{ sourceId: "a", backend: "portunus" }]);
    expect(sourcesOnPortunus(raw, noVault)).toEqual(["a"]);
  });

  it("counts a session the keepalive found in the vault, unless a setting or a local file takes precedence", () => {
    const raw = { sources: [
      { id: "found", enabled: true, settings: {} },
      { id: "pinned", enabled: true, settings: { sessionBackend: "local" } },
      { id: "hasfile", enabled: true, settings: {} },
      { id: "off", enabled: false, settings: {} },
    ] };
    const probe: SessionProbe = {
      vaultIds: () => ["found", "pinned", "hasfile", "off", "unlisted"],
      localExists: (path) => path.includes("hasfile"),
    };
    expect(sourcesOnPortunus(raw, probe).sort()).toEqual(["found", "unlisted"]);
    expect(sessionPlacements(raw, probe)).toEqual(expect.arrayContaining([
      { sourceId: "found", backend: "portunus", implicit: true },
      { sourceId: "unlisted", backend: "portunus", implicit: true },
    ]));
  });

  it("moves a session found in the vault back to local, writing local out for a listed source", async () => {
    const w = world({ portunus: session, local: null, vault: ["otherboard"] });
    expect(await moveSession("otherboard", "local", w.deps)).toMatchObject({ ok: true, moved: true });
    expect(w.stores.local).toEqual(session);
    expect(backendOf(w.config(), "otherboard")).toBe("local");
  });

  it("moves an unlisted vault session to the local file without touching config, and never the other way", async () => {
    const w = world({ portunus: session, local: null, vault: ["unlisted"] });
    expect(await moveSession("unlisted", "local", w.deps)).toMatchObject({ ok: true, moved: true });
    expect(w.stores.local).toEqual(session);
    expect(w.saves).toEqual([]);
    expect(await moveSession("unlisted", "portunus", world({ vault: [] }).deps)).toMatchObject({ ok: false });
  });

  it("compares sessions regardless of key order", () => {
    const reordered = { origins: [], cookies: session.cookies.map((c) => Object.fromEntries(Object.entries(c).reverse())) } as unknown as StorageState;
    expect(sameSession(session, reordered)).toBe(true);
    expect(sameSession(session, { ...session, cookies: [] })).toBe(false);
  });
});
