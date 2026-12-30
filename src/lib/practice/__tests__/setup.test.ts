import { describe, expect, it } from "vitest";
import { practiceOffered, practiceSetupFrom } from "../setup.js";

const practice = { cardeaReceptionist: "practice-desk", cardeaToken: "env:CARDEA_TOKEN" };
const vars: Record<string, string> = { CARDEA_TOKEN: "made-up-token" };
const read = (name: string) => vars[name];

describe("practice setup (PANT-4336)", () => {
  it("is not offered, and says so plainly, before `practice` is set", () => {
    expect(practiceOffered({})).toBe(false);
    expect(practiceSetupFrom({}, read, {})).toEqual({ ok: false, reason: "Lessons are not set up. Add `practice` in Settings (docs/PANT-4336.md)." });
  });

  it("reaches both by address: the plugin setting, else the env var, else the default", () => {
    expect(practiceSetupFrom({ practice }, read, {})).toEqual({
      ok: true,
      value: { kuebikoUrl: "http://127.0.0.1:8762", cardeaUrl: "http://127.0.0.1:8752", receptionist: "practice-desk", token: "made-up-token" },
    });
    const raw = { practice, plugins: { "plugin.kuebiko": { url: "http://learn.example:8762" } } };
    expect(practiceSetupFrom(raw, read, { CARDEA_API_URL: "http://desk.example:8752" })).toMatchObject({
      ok: true, value: { kuebikoUrl: "http://learn.example:8762", cardeaUrl: "http://desk.example:8752" },
    });
  });

  it.each([
    ["Kuebiko", "plugin.kuebiko"],
    ["Cardea", "plugin.cardea"],
  ])("says so when %s is switched off", (name, id) => {
    expect(practiceSetupFrom({ practice, plugins: { [id]: { enabled: false } } }, read, {})).toEqual({ ok: false, reason: `${name} is switched off in Settings → Plugins.` });
  });

  it("names a missing token variable, never a value", () => {
    const result = practiceSetupFrom({ practice: { ...practice, cardeaToken: "env:NOT_SET_HERE" } }, read, {});
    expect(result).toEqual({ ok: false, reason: "practice.cardeaToken names NOT_SET_HERE, which is not set. Add it to .env." });
  });
});
