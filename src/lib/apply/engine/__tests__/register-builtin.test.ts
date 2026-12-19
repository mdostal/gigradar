import { describe, expect, it } from "vitest";
import { getAtsDriver, registerAtsDriver, registerBuiltinAtsDrivers, resolveAtsDriver, type AtsDriver } from "../index.js";

describe("registerBuiltinAtsDrivers", () => {
  it("registers the Greenhouse driver, and is safe to call twice", () => {
    registerBuiltinAtsDrivers();
    registerBuiltinAtsDrivers();

    expect(getAtsDriver("greenhouse")?.label).toBe("Greenhouse");
    expect(resolveAtsDriver("https://job-boards.greenhouse.io/examplerobotics/jobs/4000001")?.id).toBe("greenhouse");
  });

  it("leaves room for a private driver registered from the user layer with no core edit", () => {
    const privateDriver: AtsDriver = {
      id: "test-private-ats",
      label: "A private ATS",
      matches: (url) => new URL(url).hostname === "apply.private.example.com",
      snapshot: (_html, url) => ({ driverId: "test-private-ats", url, state: "form", questions: [], errors: [] }),
      plan: () => [],
      submitAction: () => null,
    };
    registerBuiltinAtsDrivers();
    registerAtsDriver(privateDriver);

    expect(resolveAtsDriver("https://apply.private.example.com/role/7")).toBe(privateDriver);
  });
});
