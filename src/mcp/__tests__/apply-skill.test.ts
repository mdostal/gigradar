// The apply skill (#688): a run takes its order and its stops from core. The
// skill names no order, level or figure of its own.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCKED_REASONS } from "../../lib/apply/blockers.js";
import { CONFIG_SCHEMA_VERSION } from "../../lib/config/schema.js";
import { STARTED_WITHOUT_OUTCOME } from "../../lib/store/apply-started.js";

const skill = readFileSync(path.resolve(__dirname, "../../../.claude/skills/gigradar-apply/SKILL.md"), "utf8");
/** One line, so a phrase is found wherever the text wraps. */
const text = skill.replace(/\s+/g, " ");

describe("gigradar-apply skill", () => {
  it("stops without `core`, on a stale build and below the config schema it needs", () => {
    expect(text).toMatch(/no `core`/);
    expect(text).toContain("`core.stale` is true");
    expect(text).toContain("`core.restartStep`");
    const lowest = Number(/`core\.configSchema` is lower than (\d+)/.exec(text)?.[1]);
    expect(lowest).toBeGreaterThanOrEqual(1);
    // A number above this build's own would stop every run.
    expect(lowest).toBeLessThanOrEqual(CONFIG_SCHEMA_VERSION);
  });

  it("has a dry-run branch that says so first, lists and ends", () => {
    const branch = /## Dry run\n([\s\S]*?)\n## /.exec(skill)?.[1]?.replace(/\s+/g, " ") ?? "";
    for (const part of ["`dryRun`", "first line", "nothing will be sent", "would have been sent", "Never report it as a worked run", "Never switch"]) expect(branch).toContain(part);
  });

  it("has the run read the posting and close a gig that does not fit with a reason", () => {
    expect(text).toMatch(/read the whole description/i);
    expect(text).toMatch(/`update_gig_status` with `ignored` and a `reason`/);
    // The check needs no slot for new work, so a refused gig never holds one.
    expect(text.indexOf("Call `check_submit`")).toBeGreaterThan(0);
    expect(text.indexOf("Call `check_submit`")).toBeLessThan(text.indexOf("call `reserve_apply_slots`"));
    expect(text).toMatch(/`check_submit` immediately before every submit/);
    // cutover counts a judged gig by its slot, this report and the reason.
    const [reserve, started, close] = ["call `reserve_apply_slots`", "report `started`", "`update_gig_status` with `ignored`"].map((part) => text.indexOf(part));
    expect(reserve).toBeGreaterThan(0);
    expect(started).toBeGreaterThan(reserve!);
    expect(close).toBeGreaterThan(started!);
  });

  it("does the research before it reserves, and records each send with every field asked for", () => {
    expect(text.indexOf("`research_public_info`")).toBeGreaterThan(0);
    expect(text.indexOf("`research_public_info`")).toBeLessThan(text.indexOf("call `reserve_apply_slots`"));
    for (const field of ["resumeUsed", "coverLetterUsed", "answersUsed", "confirmation", "payAsked", "postingText"]) expect(text).toContain(`\`${field}\``);
    expect(text).toContain("`missing`");
  });

  it("looks for proof before it touches a gig started without an outcome, and says what to do in each case", () => {
    const part = /## A gig started without an outcome\n([\s\S]*?)\n## /.exec(skill)?.[1]?.replace(/\s+/g, " ") ?? "";
    expect(part).toContain(STARTED_WITHOUT_OUTCOME);
    for (const words of ["own applications page", "confirmation mail", "**Proof:**", "`record_application`", "**No proof:**", "`resume_stuck_application`",
      "`owner-cleared`", "**Undecided:**", "send no report", "at the end", "`liveSend: true`"]) expect(part).toContain(words);
  });

  it("parks a doubtful gig, goes on, and asks all such questions together at the end", () => {
    const doubt = text.slice(text.indexOf("When the text leaves doubt"), text.indexOf("A gig closed as no fit"));
    for (const words of ["`blocked`", "`other`", "`result.checkpoint`", "leave its tab open", "go on with the next gig", "at the end"]) expect(doubt).toContain(words);
    // A real wall keeps its rule (#525).
    expect(text).toMatch(/On any other blocker, keep the tab open .* end the turn with a question/);
  });

  it("reports what this run sent, apart from what the day shows", () => {
    expect(text).toContain("how many applications this run sent");
    expect(text).toContain("not a worked run");
    expect(text).toContain("`skippedSummary`");
  });

  it("holds no level id, setting value, floor or pay figure", () => {
    expect(text).not.toMatch(/[$€£]\s?\d|\d\s?[kK]\b|\d+\s*(?:\/|per |an? )\s*(?:h|hour|hr|month|year|yr)\b|\d{1,3},\d{3}/);
    expect(text).not.toMatch(/priorityLevels|levelCeilings|payNotPostedBefore|private ?floor/i);
    // Level ids are kebab-case. Any such name must be one of core's own words.
    const own = new Set<string>([...BLOCKED_REASONS, "needs-answer", "rate-limited", "check-pay", "not-posted", "not-asked", "dry-run", "owner-cleared", "already-applied"]);
    const named = [...text.matchAll(/["`]([a-z0-9]+(?:-[a-z0-9]+)+)["`]/g)].map((m) => m[1]!);
    expect(named.filter((name) => !own.has(name) && name !== "current-build")).toEqual([]);
  });
});
