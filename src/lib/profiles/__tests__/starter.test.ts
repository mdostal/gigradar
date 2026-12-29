// The dashboard's add form builds a first needs group from a few fields (#660).
import { describe, expect, it } from "vitest";

import { ConfigSchema } from "../../config/schema.js";
import { starterNeedsGroup } from "../starter.js";

const person = { name: "Lee Fixture", roles: ["Analyst"], skills: ["SQL"], timezone: "UTC" };

describe("starterNeedsGroup", () => {
  it("builds a group the config schema accepts", () => {
    const group = starterNeedsGroup({ minRate: 80, types: ["contract", "fractional"], remoteOnly: true });
    expect(ConfigSchema.safeParse({ profile: person, groups: [group], sources: [] }).success).toBe(true);
    expect(group).toMatchObject({ needs: { remoteOnly: true, engagementProfiles: [{ minRate: 80, highRate: 120 }] } });
  });

  it("refuses a missing floor, a high rate under the floor, or no engagement type", () => {
    expect(() => starterNeedsGroup({ minRate: Number.NaN, types: ["contract"], remoteOnly: false })).toThrow(/floor/);
    expect(() => starterNeedsGroup({ minRate: 80, highRate: 50, types: ["contract"], remoteOnly: false })).toThrow(/high rate/);
    expect(() => starterNeedsGroup({ minRate: 80, types: [], remoteOnly: false })).toThrow(/engagement type/);
  });
});
