// Cross-board aliases (#475). Every id and URL here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jobIdentities } from "../../apply/job-url.js";
import { closeDb, getDb } from "../db.js";
import { linkedJobIdentities, linkJobUrls, unlinkJobUrls } from "../job-links.js";

const REPOST = "https://www.linkedin.com/jobs/view/3900000777/";
const MARKET = "https://marketplace.example/jobs/northwind-staff-platform-42";
const ATS = "https://boards.greenhouse.io/northwind/jobs/4012345";

let tmpDir: string;
let db: DatabaseSync;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-job-links-"));
  db = getDb({ path: path.join(tmpDir, "gigs.db") });
});

afterEach(() => {
  closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const ids = (url: string) => [...jobIdentities(url)];

describe("linkJobUrls / linkedJobIdentities", () => {
  it("links two URLs both ways, once", () => {
    expect(linkJobUrls([REPOST, MARKET, null, "not a url"], { db })).toBe(1);
    expect(linkJobUrls([MARKET, REPOST], { db })).toBe(0);
    expect(linkedJobIdentities(ids(REPOST), { db })).toEqual(new Set([...ids(REPOST), ...ids(MARKET)]));
    expect(linkedJobIdentities(ids(MARKET), { db })).toEqual(new Set([...ids(MARKET), ...ids(REPOST)]));
  });

  it("follows a chain of links", () => {
    linkJobUrls([REPOST, MARKET], { db });
    linkJobUrls([MARKET, ATS], { db });
    expect(linkedJobIdentities(ids(REPOST), { db })).toEqual(new Set([...ids(REPOST), ...ids(MARKET), ...ids(ATS)]));
  });

  it("stores nothing for one URL, and an unlinked identity is only itself", () => {
    expect(linkJobUrls([REPOST], { db })).toBe(0);
    expect(linkedJobIdentities(ids(ATS), { db })).toEqual(new Set(ids(ATS)));
  });

  it("unlinks a wrong alias both ways and keeps the other links", () => {
    linkJobUrls([REPOST, MARKET, ATS], { db });
    expect(unlinkJobUrls([MARKET, REPOST], { db })).toBe(1);
    expect(unlinkJobUrls([MARKET, REPOST], { db })).toBe(0);
    expect(linkedJobIdentities(ids(MARKET), { db })).toEqual(new Set(ids(MARKET)));
    expect(linkedJobIdentities(ids(REPOST), { db })).toEqual(new Set([...ids(REPOST), ...ids(ATS)]));
  });
});
