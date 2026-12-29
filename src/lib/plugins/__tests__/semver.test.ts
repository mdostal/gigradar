import { describe, expect, it } from "vitest";
import { findVersion, isValidRange, satisfies } from "../semver.js";

describe("plugin semver ranges (PANT-3931)", () => {
  it.each([
    ["0.34.0", ">=0.19.0 <1.0.0", true],
    ["0.18.9", ">=0.19.0 <1.0.0", false],
    ["1.0.0", ">=0.19.0 <1.0.0", false],
    ["0.1.5", "^0.1.0", true],
    ["0.2.0", "^0.1.0", false],
    ["1.9.0", "^1.2.3", true],
    ["2.0.0", "^1.2.3", false],
    ["1.2.9", "~1.2.3", true],
    ["1.3.0", "~1.2.3", false],
    ["1.4.2", "1.x", true],
    ["2.0.0", "1.x", false],
    ["0.5.7", "0.5", true],
    ["3.0.0", "<2 || >=3", true],
    ["2.5.0", "<2 || >=3", false],
    ["4.0.0", "*", true],
    ["0.16.0", "= 0.16.0", true],
  ])("%s in %s is %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });

  it("matches a prerelease only against a comparator naming it", () => {
    expect(satisfies("0.35.0-dev.1", ">=0.19.0 <1.0.0")).toBe(false);
    expect(satisfies("0.35.0-dev.2", ">=0.35.0-dev.1 <1.0.0")).toBe(true);
  });

  it("never matches what it cannot read", () => {
    expect(satisfies("not-a-version", ">=0.1.0")).toBe(false);
    expect(satisfies("1.0.0", "garbage range")).toBe(false);
    expect(isValidRange(">=0.1.0 <0.2.0")).toBe(true);
    expect(isValidRange(">>1")).toBe(false);
    expect(isValidRange("")).toBe(false);
    expect(isValidRange("<*")).toBe(false);
    expect(isValidRange(">x")).toBe(false);
    expect(isValidRange(">=*")).toBe(true);
    expect(isValidRange("1.2-beta")).toBe(false);
  });

  it("finds the version in a tool's --version output", () => {
    expect(findVersion("mnemosyne v0.16.0\n")).toBe("0.16.0");
    expect(findVersion("portunus 0.34.0 (python 3.12)")).toBe("0.34.0");
    expect(findVersion("no version here")).toBeNull();
  });
});
