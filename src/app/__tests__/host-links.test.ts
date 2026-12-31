import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config.js";
import { frameLinkTarget } from "../host-links";

const here = "http://gigradar.localhost";

describe("frameLinkTarget", () => {
  it("hands outside links to the app showing the page", () => {
    expect(frameLinkTarget("https://example.com/job", "_blank", here)).toBe("host");
    expect(frameLinkTarget("https://app.t3.codes/new?prompt=hi", "", here)).toBe("host");
  });
  it("keeps gigradar pages in the frame", () => {
    expect(frameLinkTarget(`${here}/gigs/a`, "_blank", here)).toBe("here");
    expect(frameLinkTarget(`${here}/pipeline`, "", here)).toBeNull();
  });
  it("leaves other link kinds alone", () => {
    expect(frameLinkTarget("mailto:a@example.com", "", here)).toBeNull();
    expect(frameLinkTarget("not a url", "", here)).toBeNull();
  });
});

it("lets only the named apps show gigradar in a frame", async () => {
  const [rule] = (await nextConfig.headers?.()) ?? [];
  expect(rule?.headers).toContainEqual({
    key: "Content-Security-Policy",
    value: "frame-ancestors 'self' http://shell.pantheon.localhost:8740 t3code://app",
  });
});
