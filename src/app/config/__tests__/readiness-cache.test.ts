import { beforeEach, expect, it, vi } from "vitest";

const check = vi.fn();
vi.mock("@/lib/auth/session-readiness", () => ({
  inspectSession: async (...args: unknown[]) => ({ readiness: await check(...args), cookieExpiry: null, vaultExpiry: null }),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/profiles/registry", () => ({ requireProfile: (id: string) => ({ id, label: id, status: "active" }) }));

const { forgetPageReadiness, pageReadiness } = await import("../readiness-cache");
const { DEFAULT_PROFILE_ID, runInProfile, setProcessProfile } = await import("@/lib/store/profile-context");
const { selectSearchProfileAction } = await import("../../search-profile-actions");
const source = { id: "board", enabled: true, settings: { sessionBackend: "portunus" } } as never;

beforeEach(() => {
  forgetPageReadiness();
  check.mockReset();
  vi.useRealTimers();
});

it("checks live the first time, then answers from the cache", async () => {
  check.mockResolvedValue("connected");
  expect(await pageReadiness(source)).toBe("connected");
  expect(await pageReadiness(source)).toBe("connected");
  expect(check).toHaveBeenCalledTimes(1);
});

it("serves the stale answer and refreshes once in the background after a minute", async () => {
  vi.useFakeTimers({ now: 0 });
  check.mockResolvedValueOnce("needs-login").mockResolvedValue("connected");
  expect(await pageReadiness(source)).toBe("needs-login");
  vi.setSystemTime(61_000);
  expect(await pageReadiness(source)).toBe("needs-login");
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(2));
  expect(await pageReadiness(source)).toBe("connected");
  expect(check).toHaveBeenCalledTimes(2);
});

it("checks live again after forgetPageReadiness", async () => {
  check.mockResolvedValueOnce("needs-login").mockResolvedValue("connected");
  expect(await pageReadiness(source)).toBe("needs-login");
  forgetPageReadiness();
  expect(await pageReadiness(source)).toBe("connected");
});

it("keeps each search profile's answer apart (#660)", async () => {
  check.mockResolvedValueOnce("connected").mockResolvedValue("needs-login");
  expect(await pageReadiness(source)).toBe("connected");
  expect(await runInProfile("kim-fixture", () => pageReadiness(source))).toBe("needs-login");
  expect(await pageReadiness(source)).toBe("connected");
  expect(check).toHaveBeenCalledTimes(2);
});

it("checks live again after a profile switch", async () => {
  check.mockResolvedValueOnce("needs-login").mockResolvedValue("connected");
  expect(await pageReadiness(source)).toBe("needs-login");
  try {
    expect((await selectSearchProfileAction("kim-fixture")).ok).toBe(true);
    expect((await selectSearchProfileAction(DEFAULT_PROFILE_ID)).ok).toBe(true);
  } finally {
    setProcessProfile(DEFAULT_PROFILE_ID);
  }
  expect(await pageReadiness(source)).toBe("connected");
});
