// sourceForUrls (#564): a job URL's host to the configured source that reads it. Every URL is invented.
import { describe, expect, it } from "vitest";
import { configuredSourceHosts, sourceForUrls } from "../source-for-url.js";

describe("sourceForUrls", () => {
  it("maps a host or subdomain through the built-in origins and platform home", () => {
    const sources = [{ id: "ladders" }, { id: "linkedin" }];
    expect(sourceForUrls(["https://www.theladders.com/job/x_81234567"], sources)).toEqual({ sourceId: "ladders", host: "theladders.com" });
    expect(sourceForUrls(["https://de.linkedin.com/jobs/view/123"], sources)).toEqual({ sourceId: "linkedin", host: "de.linkedin.com" });
  });

  it("reads a config-driven source's settings.url and allowedOrigins", () => {
    const sources = [
      { id: "my-board", settings: { url: "https://jobs.example.org/remote" } },
      { id: "my-login-board", settings: { allowedOrigins: ["boards.example.net"] } },
    ];
    expect(sourceForUrls(["https://jobs.example.org/listing/9"], sources)?.sourceId).toBe("my-board");
    expect(sourceForUrls(["https://boards.example.net/a"], sources)?.sourceId).toBe("my-login-board");
  });

  it("only maps configured sources, tries the URLs in order and prefers the longest domain", () => {
    expect(sourceForUrls(["https://www.theladders.com/job/x_81234567"], [])).toBeUndefined();
    expect(sourceForUrls([null, "https://www.theladders.com/job/x"], [{ id: "ladders" }])?.sourceId).toBe("ladders");
    const nested = [{ id: "wide", settings: { url: "https://example.org/" } }, { id: "narrow", settings: { url: "https://jobs.example.org/" } }];
    expect(sourceForUrls(["https://jobs.example.org/1"], nested)?.sourceId).toBe("narrow");
    expect(sourceForUrls(["https://notexample.org/1"], nested)).toBeUndefined();
  });

  it("reads configured sources from a raw config document", () => {
    expect(configuredSourceHosts({ sources: [{ id: "ladders", enabled: true }, { enabled: true }, "x"] })).toEqual([{ id: "ladders", settings: undefined }]);
    expect(configuredSourceHosts(null)).toEqual([]);
  });
});
