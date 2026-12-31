import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ raw: {} as Record<string, unknown>, fail: false }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/config/save", () => ({
  readRawConfig: () => state.raw,
  peekRawConfig: () => state.raw,
  saveConfig: (edits: Record<string, unknown>) => {
    if (state.fail) return { ok: false, error: "notify.maxPerDay: too big" };
    state.raw = { ...state.raw, ...edits };
    return { ok: true, data: state.raw };
  },
}));

import { ConfigSchema } from "@/lib/config/schema";
import { notificationSettings, type NotificationMode } from "@/lib/notify/policy";
import { saveNotificationSettingsAction } from "../actions";

beforeEach(() => { state.raw = {}; state.fail = false; });
const stored = () => notificationSettings(state.raw as Parameters<typeof notificationSettings>[0]);

describe("saving notification settings (PANT-4782)", () => {
  it("keeps the webhook reference, and reads back exactly what was chosen", async () => {
    state.raw = { notify: { webhookUrl: "env:HOOK" }, sources: [] };
    const chosen = { ...notificationSettings(), maxPerDay: 2, summaryTime: "18:30", quietHours: { enabled: true, start: "21:00", end: "07:00" } };
    chosen.kinds = { ...chosen.kinds, reply: "summary", activity: "off" };
    expect(await saveNotificationSettingsAction(chosen)).toMatchObject({ ok: true });
    expect(state.raw.notify).toMatchObject({ webhookUrl: "env:HOOK" });
    expect(stored()).toEqual(chosen);
    expect(ConfigSchema.shape.notify.safeParse(state.raw.notify).success).toBe(true);
  });

  it.each<[NotificationMode, boolean]>([["on", true], ["summary", false], ["off", false]])("new matches %s agrees with the Config page's switch", async (mode, green) => {
    state.raw = { notifyOnGreenMatch: !green, notify: { kinds: { "new-match": "summary" } } };
    const base = notificationSettings();
    await saveNotificationSettingsAction({ ...base, kinds: { ...base.kinds, "new-match": mode } });
    expect(state.raw.notifyOnGreenMatch).toBe(green);
    expect(stored().kinds["new-match"]).toBe(mode);
  });

  it("reports a refused save", async () => {
    state.fail = true;
    expect(await saveNotificationSettingsAction(notificationSettings())).toMatchObject({ ok: false, error: expect.stringContaining("maxPerDay") });
  });
});
