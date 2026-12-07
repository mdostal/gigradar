import { describe, expect, it } from "vitest";
import { t3PromptFor, t3PromptLink } from "../prompt-link";

describe("t3PromptLink", () => {
  it("opens a draft in the gigradar repo with the prompt encoded", () => {
    const url = new URL(t3PromptLink("Fix the build & more"));
    expect(url.origin + url.pathname).toBe("https://app.t3.codes/new");
    expect(url.searchParams.get("repo")).toBe("mdostal/gigradar");
    expect(url.searchParams.get("prompt")).toBe("Fix the build & more");
  });

  it("caps the prompt at T3's 8,000 characters", () => {
    const url = new URL(t3PromptLink("x".repeat(9000)));
    expect(url.searchParams.get("prompt")).toHaveLength(8000);
  });
});

describe("t3PromptFor", () => {
  it.each([
    ["gig", "get_gig"],
    ["draft", "get_draft"],
    ["source", "get_source_health"],
  ] as const)("names the %s tool and the item key", (kind, tool) => {
    const prompt = t3PromptFor({ kind, key: "k-1", label: "Senior dev" });
    expect(prompt).toContain(tool);
    expect(prompt).toContain("k-1");
  });
});
