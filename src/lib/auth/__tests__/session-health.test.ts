import { afterEach, expect, it, vi } from "vitest";
import { getDb, closeDb } from "../../store/db.js";
import { expiryStatus, sessionAlerts } from "../../store/session-health.js";
import { PLATFORM_ORIGINS } from "../../sources/origins.js";
import { VerificationChallengeError } from "../../sources/verification-challenge.js";
import { withBrowserSession, SessionAuthError } from "../browser-session.js";
import { inspectSession } from "../session-readiness.js";
import { keepaliveTargets, probeSession, storedSource } from "../session-keepalive.js";

vi.mock("../browser-session.js", async original => ({
  ...await original<typeof import("../browser-session.js")>(),
  withBrowserSession: vi.fn(),
}));
vi.mock("../session-backend.js", async original => ({
  ...await original<typeof import("../session-backend.js")>(),
  isPortunusAvailable: async () => true,
}));
vi.mock("../session-readiness.js", () => ({ inspectSession: vi.fn() }));
const plugin = vi.hoisted(() => ({ portunusOn: true }));
vi.mock("../../plugins/manager.js", async original => ({
  ...await original<typeof import("../../plugins/manager.js")>(),
  portunusSwitchedOn: () => plugin.portunusOn,
}));

afterEach(() => {
  closeDb();
  vi.resetAllMocks();
});

const cfg = { id: "contra", enabled: true, settings: { sessionBackend: "portunus", sessionWarningDays: 2 } };
const day = 86_400_000;

it("covers the catalogue and discovers an inbox-only vault without enabling a disabled source", async () => {
  expect(keepaliveTargets().map(t => t.sourceId)).toEqual(expect.arrayContaining(Object.keys(PLATFORM_ORIGINS)));
  vi.mocked(inspectSession).mockResolvedValue({ readiness: "connected", cookieExpiry: null, vaultExpiry: null });
  expect(await storedSource("contra")).toMatchObject({ id: "contra", settings: { sessionBackend: "portunus" } });
  expect(await storedSource("contra", { ...cfg, enabled: false })).toBeUndefined();
});

it("does not look in the vault while the Portunus plugin is switched off (PANT-3931)", async () => {
  vi.mocked(inspectSession).mockResolvedValue({ readiness: "connected", cookieExpiry: null, vaultExpiry: null });
  plugin.portunusOn = false;
  try {
    expect(await storedSource("contra")).toBeUndefined();
    expect(inspectSession).not.toHaveBeenCalled();
  } finally {
    plugin.portunusOn = true;
  }
});

it("uses the earlier expiry, including the configured boundary", () => {
  expect(expiryStatus(cfg, { cookieExpiry: null, vaultExpiry: null }, 0)).toBe("live");
  expect(expiryStatus(cfg, { cookieExpiry: 3 * day, vaultExpiry: 2 * day }, 0)).toBe("expiring");
  expect(expiryStatus(cfg, { cookieExpiry: day, vaultExpiry: null }, day)).toBe("expired");
});

it("records only metadata through rejection, verification, near-expiry and recovery", async () => {
  const target = keepaliveTargets().find(t => t.sourceId === cfg.id)!;
  const visit = vi.mocked(withBrowserSession);
  visit.mockRejectedValueOnce(new SessionAuthError("SECRET"));
  await expect(probeSession(target, cfg)).rejects.toThrow("SECRET");
  expect(visit.mock.calls[0]?.[0]).toMatchObject({ attended: false, snapshotOnly: true, allowedOrigins: ["contra.com"] });
  expect(sessionAlerts()).toEqual([{ sourceId: "contra", status: "expired", checkedAt: expect.any(String), resyncUrl: "/issues#session-contra" }]);
  visit.mockRejectedValueOnce(new VerificationChallengeError(cfg.id, target.url));
  await expect(probeSession(target, cfg)).rejects.toThrow(VerificationChallengeError);
  expect(sessionAlerts()[0]?.status).toBe("challenge");
  vi.mocked(inspectSession).mockResolvedValueOnce({ readiness: "connected", cookieExpiry: Date.now() + day, vaultExpiry: null })
    .mockResolvedValueOnce({ readiness: "connected", cookieExpiry: null, vaultExpiry: null });
  await probeSession(target, cfg);
  expect(sessionAlerts()[0]?.status).toBe("expiring");
  await probeSession(target, cfg);
  expect(sessionAlerts()).toEqual([]);
  expect(getDb().prepare("SELECT * FROM session_health").all()).toEqual([
    { backend: "portunus", source_id: "contra", status: "live", checked_at: expect.any(String) },
  ]);
});
