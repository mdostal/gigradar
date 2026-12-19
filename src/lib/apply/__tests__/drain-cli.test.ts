import { describe, expect, it } from "vitest";
import { parseDrainArgs } from "../drain-cli.js";

describe("parseDrainArgs", () => {
  it("reads the platform, with a small default batch and a headless browser", () => {
    expect(parseDrainArgs(["--platform", "greenhouse"])).toEqual({ platform: "greenhouse", max: 10, headed: false });
  });

  it("reads --max and --headed", () => {
    expect(parseDrainArgs(["--headed", "--max", "3", "--platform", "greenhouse"])).toEqual({ platform: "greenhouse", max: 3, headed: true });
  });

  it.each([[[]], [["--platform"]], [["--platform", "greenhouse", "--max", "0"]], [["--platform", "greenhouse", "--max", "x"]], [["--everything"]]])(
    "rejects %j",
    (argv) => {
      expect(() => parseDrainArgs(argv as string[])).toThrow();
    },
  );
});
