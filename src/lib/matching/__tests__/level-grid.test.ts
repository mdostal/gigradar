// Levels over a grid of invented gigs without a stated type, against results
// recorded with the code from before types were inferred. A guess may give a
// gig a level or a better one, never take a level away.
import { expect, it } from "vitest";
import { assignPriorityLevel } from "../priority-level.js";
import baseline from "./fixtures/level-grid-baseline.json" with { type: "json" };
import { levelConfig, levelGigs, levelSets } from "./fixtures/level-grid.js";

const recorded = baseline.results as Record<string, string>;

it("covers every recorded cell, and the record holds gigs with and without a level", () => {
  expect(Object.keys(recorded)).toEqual(Object.keys(levelSets));
  for (const cells of Object.values(recorded)) {
    expect(cells).toHaveLength(levelGigs.length);
    expect(cells).toMatch(/^[\d-]+$/);
  }
  expect(Object.values(recorded).join("")).toMatch(/^(?=.*0)(?=.*1)(?=.*-)/);
});

it.each(Object.entries(levelSets))("no gig loses its level or gets a lower one: %s", (name, levels) => {
  const worse: string[] = [];
  levelGigs.forEach((gig, i) => {
    const before = recorded[name]![i]!;
    const { levelId, reasons } = assignPriorityLevel(gig, levelConfig(levels));
    const now = levelId === null ? Infinity : levels.findIndex((level) => level.id === levelId);
    if (before !== "-" && now > Number(before)) worse.push(JSON.stringify({ gig, before, now, reasons }));
  });
  expect(worse).toEqual([]);
});

it("gives a level to gigs that had none", () => {
  const gained = Object.entries(levelSets).flatMap(([name, levels]) =>
    levelGigs.filter((gig, i) => recorded[name]![i] === "-" && assignPriorityLevel(gig, levelConfig(levels)).levelId !== null));
  expect(gained.length).toBeGreaterThan(0);
});
