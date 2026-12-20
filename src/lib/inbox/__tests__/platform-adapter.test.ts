// The read-only contract of a platform inbox adapter (PANT-3193). Every platform here is invented.
import { afterEach, describe, expect, it } from "vitest";
import {
  assertReadOnlyInboxAdapter, getPlatformInboxAdapter, listPlatformInboxAdapters, registerPlatformInboxAdapter,
  resetPlatformInboxAdaptersForTests, type PlatformInboxAdapter, type PlatformInboxResult,
} from "../platform-adapter.js";

const EMPTY: PlatformInboxResult = { threads: [], invites: [], authState: "ok" };

afterEach(() => resetPlatformInboxAdaptersForTests());

describe("platform inbox adapter contract", () => {
  it("registers a read-only adapter", async () => {
    const adapter: PlatformInboxAdapter = { platformId: "exampleboard", fetchInbox: async () => EMPTY };
    registerPlatformInboxAdapter(adapter);
    expect(getPlatformInboxAdapter("exampleboard")).toBe(adapter);
    expect(listPlatformInboxAdapters()).toEqual([adapter]);
    await expect(adapter.fetchInbox({ storageState: { cookies: [], origins: [] } })).resolves.toEqual(EMPTY);
  });

  it("refuses an adapter that carries any other method", () => {
    const sends = { platformId: "exampleboard", fetchInbox: async () => EMPTY, sendReply: async () => undefined };
    expect(() => registerPlatformInboxAdapter(sends as PlatformInboxAdapter)).toThrow(/read-only by contract.*sendReply/);
    expect(getPlatformInboxAdapter("exampleboard")).toBeUndefined();
  });

  it("refuses a method hidden on a class prototype", () => {
    class Base {
      acceptInvite(): void {}
    }
    class Adapter extends Base implements PlatformInboxAdapter {
      readonly platformId = "exampleboard";
      async fetchInbox(): Promise<PlatformInboxResult> {
        return EMPTY;
      }
    }
    expect(() => assertReadOnlyInboxAdapter(new Adapter())).toThrow(/acceptInvite/);
  });

  it("accepts a class adapter with only fetchInbox and data fields", () => {
    class Adapter implements PlatformInboxAdapter {
      readonly platformId = "exampleboard";
      readonly label = "Example Board";
      async fetchInbox(): Promise<PlatformInboxResult> {
        return EMPTY;
      }
    }
    expect(() => assertReadOnlyInboxAdapter(new Adapter())).not.toThrow();
  });

  it("needs a platform id and fetchInbox", () => {
    expect(() => assertReadOnlyInboxAdapter({ platformId: "", fetchInbox: async () => EMPTY })).toThrow(/platformId/);
    expect(() => assertReadOnlyInboxAdapter({ platformId: "x" } as PlatformInboxAdapter)).toThrow(/fetchInbox/);
  });
});
