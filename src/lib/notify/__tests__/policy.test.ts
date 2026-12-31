import { describe, expect, it } from "vitest";
import { ConfigSchema } from "../../config/schema.js";
import { boardName } from "../names.js";
import { effectiveSummaryTime, isQuiet, KIND_INFO, NOTIFICATION_KINDS, notificationSettings, plainText } from "../policy.js";

describe("notification settings (PANT-4782)", () => {
  it("by default only what the person must do or wants to know now is a popup", () => {
    const { kinds } = notificationSettings();
    expect(NOTIFICATION_KINDS.filter((k) => kinds[k] === "on")).toEqual(["call-soon", "interview", "reply", "needs-answer", "signed-out", "source-down"]);
    expect(kinds).toMatchObject({ problem: "summary", activity: "summary", "follow-up": "summary" });
  });

  it("the older green-match switch still means a popup until a mode is chosen", () => {
    expect(notificationSettings({}).kinds["new-match"]).toBe("off");
    expect(notificationSettings({ notifyOnGreenMatch: true }).kinds["new-match"]).toBe("on");
    expect(notificationSettings({ notifyOnGreenMatch: true, notify: { kinds: { "new-match": "summary" } } }).kinds["new-match"]).toBe("summary");
  });

  it.each([
    ["22:00", "08:00", "23:30", true], ["22:00", "08:00", "07:59", true], ["22:00", "08:00", "08:00", false],
    ["12:00", "13:00", "12:30", true], ["12:00", "13:00", "13:00", false], ["09:00", "09:00", "09:00", false],
  ])("quiet from %s to %s: at %s it is %s", (start, end, time, expected) => {
    expect(isQuiet(time, { enabled: true, start, end })).toBe(expected);
    expect(isQuiet(time, { enabled: false, start, end })).toBe(false);
  });

  it("a summary set inside quiet hours goes out when they end", () => {
    const quietHours = { enabled: true, start: "22:00", end: "08:00" };
    expect(effectiveSummaryTime({ summaryTime: "06:00", quietHours })).toBe("08:00");
    expect(effectiveSummaryTime({ summaryTime: "18:00", quietHours })).toBe("18:00");
  });

  it("text never keeps an address or an HTTP code", () => {
    expect(plainText("LinkedIn answered HTTP 429 at https://www.linkedin.com/jobs?x=1 .")).not.toMatch(/429|http|linkedin\.com/);
    expect(plainText("Failed (status code: 503), try later")).toBe("Failed, try later");
    expect(plainText("Staff Engineer, 200 people")).toBe("Staff Engineer, 200 people");
  });

  it("boards are named as people know them, never by an internal id", () => {
    expect(["linkedin", "linkedin-feed", "gofractional", "builtin-signed-in", "workday", "my-private-scraper"].map((id) => boardName(id, "One board")))
      .toEqual(["LinkedIn", "LinkedIn", "GoFractional", "BuiltIn", "Workday", "One board"]);
  });

  it("the config accepts each kind and mode, and refuses a wrong one", () => {
    const notify = ConfigSchema.shape.notify;
    for (const kind of NOTIFICATION_KINDS) expect(notify.safeParse({ kinds: { [kind]: "summary" } }).success, KIND_INFO[kind].label).toBe(true);
    for (const wrong of [{ kinds: { reply: "loud" } }, { kinds: { nonsense: "on" } }, { summaryTime: "9 am" }, { maxPerDay: -1 }, { sourceDownAfterHours: 0 }]) {
      expect(notify.safeParse(wrong).success, JSON.stringify(wrong)).toBe(false);
    }
  });
});
