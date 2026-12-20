import { expect, it } from "vitest";
import { bandPoint } from "../pay.js";

it("selects the requested band point and falls back to the only posted end", () => {
  const rate = { unit: "hour", min: 20, max: 60 } as const;
  expect(bandPoint(rate, "min")).toBe(20);
  expect(bandPoint(rate, "upper-mid")).toBe(50);
  expect(bandPoint(rate, "max")).toBe(60);
  expect(bandPoint({ unit: "hour", min: 20 }, "upper-mid")).toBe(20);
  expect(bandPoint({ unit: "hour", max: 60 }, "upper-mid")).toBe(60);
  expect(bandPoint(undefined, "upper-mid")).toBeUndefined();
});
