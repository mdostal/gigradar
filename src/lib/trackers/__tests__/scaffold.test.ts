import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { localTrackerRecipes, trackerRecipeDirectory } from "../local-recipes.js";
import { appliedPageUrl, pageShape, readRecipeRows, trackerRecipe } from "../recipe.js";
import { assertSyntheticFixture, makeTrackerFixture } from "../scaffold-fixture.js";
import { getTracker } from "../tracker.js";
import { registeredTrackerSourceIds } from "../register-all.js";

const recipe = trackerRecipe.parse({
  id: "sample-board",
  listUrl: "https://board.example/applications",
  labels: [{ label: "pending", stage: "applied" }],
  selectors: {
    row: "main > article", company: "span:nth-of-type(1)", title: "h2",
    stageLabel: "span:nth-of-type(2)", updatedText: "time",
    applicationUrl: "a:nth-of-type(1)", jobUrl: "a:nth-of-type(2)", empty: null,
  },
});
const board = `<!DOCTYPE html><html><body data-user="private@example.org">
  <script>window.token = "secret"</script>
  <main class="private-person">
    <article><h2>Private Engineer</h2><span>Private Employer</span><span>Pending</span>
    <time>September 16</time><a href="/applications/hidden">Details</a><a href="/jobs/hidden">Open</a></article>
    <article><h2>Private Writer</h2><span>Private Studio</span><span>Heard from Ada Lovelace</span>
    <time>October 18</time><a href="/applications/private">Details</a><a href="https://external.example/jobs/private">External</a></article>
  </main>
</body></html>`;

describe("tracker scaffolding", () => {
  it("sends only structural tags and fixed status hints to the model", () => {
    expect(pageShape(board, true)).toBe('<body><main><article><h2></h2><span></span><span data-status-candidate></span><time></time><a></a><a></a></article><article><h2></h2><span></span><span></span><time></time><a></a><a></a></article></main></body>');
  });

  it("reproduces a capture with invented fields and ignores off-board links", () => {
    const live = readRecipeRows(board, recipe);
    const fixture = makeTrackerFixture(board, recipe, live);
    expect(live[1]?.stageLabel).toBe("Heard from Ada Lovelace");
    expect(live[1]?.jobUrl).toBeUndefined();
    expect(fixture.expected).toEqual([
      { company: "Example Organization 1", title: "Sample Position 1", stageLabel: "pending", updatedText: "3 days ago", applicationUrl: "https://board.example/example-applications/1", jobUrl: "https://board.example/example-jobs/1" },
      { company: "Example Organization 2", title: "Sample Position 2", stageLabel: "Example unmapped status", updatedText: "3 days ago", applicationUrl: "https://board.example/example-applications/2" },
    ]);
    expect(readRecipeRows(fixture.html, recipe)).toEqual(fixture.expected);
    expect(JSON.stringify(fixture)).not.toMatch(/private|Ada|October|hidden|external/i);
  });

  it("rejects contact and nested profile values without including them in diagnostics", () => {
    const profile = [{ name: "Ada Lovelace", email: "ada@example.org", phone: "+1 (202) 555-0143", links: ["https://personal.example/ada"] }];
    for (const value of ["Ada Lovelace", "ada@example.org", "1-202-555-0143", "https://personal.example/ada", "another@example.org"]) {
      expect(() => assertSyntheticFixture({ value }, profile)).toThrow("configured profile value");
    }
    expect(() => assertSyntheticFixture({ value: "Example Organization 1" }, profile)).not.toThrow();
  });

  it("fails on missing and non-distinct fields, and rejects unsafe list URLs", () => {
    expect(() => readRecipeRows("<html><body><p>Sign in</p></body></html>", recipe)).toThrow("could not find");
    expect(() => readRecipeRows(board, { ...recipe, selectors: { ...recipe.selectors, title: recipe.selectors.company } })).toThrow("distinct");
    expect(() => appliedPageUrl("https://board.example/applications?session=secret", ["board.example"])).toThrow("without credentials");
    expect(() => appliedPageUrl("https://elsewhere.example/applications", ["board.example"])).toThrow("configured host");
    expect(trackerRecipe.safeParse({ ...recipe, selectors: { ...recipe.selectors, row: "[data-private]" } }).success).toBe(false);
  });

  it("registers verified declarative trackers from user storage and skips invalid files", () => {
    const directory = trackerRecipeDirectory();
    fs.mkdirSync(directory, { recursive: true });
    const privateRecipe = { ...recipe, id: `private-board-${randomUUID()}` };
    const file = path.join(directory, `${privateRecipe.id}.json`);
    const invalid = path.join(directory, "invalid-board.json");
    try {
      fs.writeFileSync(file, JSON.stringify(privateRecipe));
      fs.writeFileSync(invalid, "{");
      expect(localTrackerRecipes()).toEqual([privateRecipe]);
      expect(registeredTrackerSourceIds()).toEqual(expect.arrayContaining([privateRecipe.id, "wellfound"]));
      expect(getTracker(privateRecipe.id)?.parse?.(board)).toEqual(readRecipeRows(board, recipe));
    } finally {
      fs.rmSync(file);
      fs.rmSync(invalid);
    }
  });
});
