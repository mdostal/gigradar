import type { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openIsolatedDb } from "../../store/db.js";
import { listEpisodes } from "../../store/episodes.js";
import { isoWeek, parseGitLog, syncGitEpisodes } from "../git.js";
import { isDebriefMail, parseSender, recordDebriefMail } from "../mail.js";

// Every name below is invented.
let db: DatabaseSync;
beforeEach(() => {
  db = openIsolatedDb();
});
afterEach(() => db.close());

describe("debrief mail", () => {
  const debrief = {
    id: "msg-1",
    threadId: "t-1",
    receivedAt: Date.parse("2026-12-02T18:00:00Z"),
    sender: "Avery Owner <avery@example.test>",
    subject: "Debrief: Acme Robotics panel",
    body: "Robin Vale asked about the Kafka migration. I reduced latency by 40%.\n\nOn Tue, someone wrote:\n> old text",
    sent: true,
  };

  it("recognises debrief subjects and nothing else", () => {
    expect(isDebriefMail({ subject: "Interview recap - platform role" })).toBe(true);
    expect(isDebriefMail({ subject: "Notes from my interview" })).toBe(true);
    expect(isDebriefMail({ subject: "Your weekly newsletter" })).toBe(false);
  });

  it("parses a sender", () => {
    expect(parseSender('"Robin Vale" <Robin@Acme.test>')).toEqual({ name: "Robin Vale", email: "robin@acme.test" });
  });

  it("stores a debrief once, without the quoted reply, and ignores other mail", () => {
    const other = { ...debrief, id: "msg-2", subject: "Lunch?" };
    expect(recordDebriefMail("avery@example.test", [debrief, other], { db })).toBe(1);
    expect(recordDebriefMail("avery@example.test", [debrief], { db })).toBe(0);
    const episode = listEpisodes({}, { db })[0]!;
    expect(episode).toMatchObject({ source: "mail", externalId: "avery@example.test:msg-1", title: "Debrief: Acme Robotics panel" });
    expect(episode.body).toContain("I reduced latency by 40%.");
    expect(episode.body).not.toContain("old text");
    expect(episode.participants).toEqual([{ name: "Avery Owner", email: "avery@example.test", owner: true }]);
  });
});

describe("git commit summaries", () => {
  const log = [
    "\x1eaaaaaaaa1\x1f2026-12-01T10:00:00+00:00\x1fAdd Kafka consumer",
    "src/consumer.ts",
    "src/consumer.test.ts",
    "",
    "\x1ebbbbbbbb2\x1f2026-12-03T10:00:00+00:00\x1fTune Postgres indexes",
    "db/migrate.sql",
    "",
    "\x1ecccccccc3\x1f2026-11-24T10:00:00+00:00\x1fInitial commit",
    "README.md",
  ].join("\n");

  it("parses git log output and labels ISO weeks", () => {
    expect(parseGitLog(log).map((c) => c.subject)).toEqual(["Add Kafka consumer", "Tune Postgres indexes", "Initial commit"]);
    expect(isoWeek("2026-12-01T10:00:00Z")).toBe("2026-W49");
    expect(isoWeek("2027-01-01T10:00:00Z")).toBe("2026-W53");
  });

  it("writes one episode per repo and week, idempotently, and never stores the author filter", async () => {
    const calls: Array<{ since: string; authors: string[] }> = [];
    const gitLog = async (_repo: string, args: { since: string; authors: string[] }) => {
      calls.push(args);
      return log;
    };
    const opts = { db, repos: [{ path: "/work/robot-arm" }], authors: ["avery@example.test"], gitLog, now: "2026-12-05T00:00:00Z" };
    expect(await syncGitEpisodes(opts)).toMatchObject({ repos: 1, episodes: 2, inserted: 2, errors: [] });
    expect(await syncGitEpisodes(opts)).toMatchObject({ inserted: 0, updated: 0 });
    expect(calls[0]).toEqual({ since: "2026-11-14T00:00:00.000Z", authors: ["avery@example.test"] });
    const episodes = listEpisodes({}, { db });
    expect(episodes.map((e) => e.externalId)).toEqual(["repo:robot-arm:2026-W48", "repo:robot-arm:2026-W49"]);
    expect(episodes[1]!.body).toContain("- 2026-12-01 Add Kafka consumer (aaaaaaaa)");
    expect(episodes[1]!.metadata).toMatchObject({ commits: 2, extensions: [".ts", ".sql"] });
    expect(JSON.stringify(episodes)).not.toContain("avery@example.test");
  });

  it("does nothing without repos or authors, and reports a failing repo", async () => {
    expect(await syncGitEpisodes({ db, repos: [], authors: ["x"] })).toMatchObject({ repos: 0 });
    const result = await syncGitEpisodes({ db, repos: [{ path: "/nope", name: "nope" }], authors: ["x"], gitLog: async () => { throw new Error("not a git repository\nmore"); } });
    expect(result.errors).toEqual(["nope: not a git repository"]);
  });
});
