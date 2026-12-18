import { beforeEach, expect, it, vi } from "vitest";

const check = vi.fn();
vi.mock("@/lib/auth/session-readiness", () => ({
  inspectSession: async (...args: unknown[]) => ({ readiness: await check(...args), cookieExpiry: null, vaultExpiry: null }),
}));

const { forgetPageReadiness, pageReadiness } = await import("../readiness-cache");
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
