import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";

import { getPlatform } from "./platforms.js";

describe("profile browser extractors", () => {
  it.each([
    ["linkedin", '<main><p class="text-body-medium break-words">Invented CTO</p></main>'],
    ["wellfound", '<h1 data-test="ProfileHeadline">Invented CTO</h1>'],
    ["gofractional", '<h1 data-testid="profile-headline">Invented CTO</h1>'],
    ["ateam", '<h1 data-testing-id="profile-title">Invented CTO</h1>'],
    ["builtin", '<input aria-label="Professional headline" value="Invented CTO">'],
    ["braintrust", '<h1 data-testid="talent-headline">Invented CTO</h1>'],
  ])("runs the %s descriptor script with browser globals alone", (platform, html) => {
    const location = { href: "https://profile.example/fictional" };
    const { document } = parseHTML(html);
    const descriptor = getPlatform(platform);
    expect(descriptor?.profileExtractorScript).toBeDefined();
    const script = descriptor!.profileExtractorScript!;
    expect(script).not.toMatch(/__name|__vite/);
    const helperCalls = transformSync(script, { keepNames: true }).code.split("__name(").length - 1;
    expect(helperCalls).toBeLessThanOrEqual(1);
    const json = runInNewContext(script, { document, location, URL });
    expect(JSON.parse(json)).toMatchObject({ url: location.href, views: [{ headline: "Invented CTO" }] });
  });
});
