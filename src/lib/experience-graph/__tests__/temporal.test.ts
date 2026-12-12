// Bi-temporal facts, mastery fields and freshness (PANT-2178), on an
// injected in-memory database with no host configured. Invented data.
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

import {
  computeFreshness,
  endOfPeriod,
  getCareerNode,
  getCareerNodeDetail,
  invalidateCareerEdge,
  invalidateCareerNode,
  linkCareerNodes,
  listCareerEdges,
  listCareerNodes,
  retrievability,
  supersedeCareerNode,
  upsertCareerNode,
} from "../index.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

function fresh() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return { db };
}

describe("upsertCareerNode v2 fields", () => {
  it("stores valid time, tier and confidence, and records when it was written", () => {
    const opts = { ...fresh(), now: "2026-02-01T00:00:00.000Z" };
    const node = upsertCareerNode(
      { kind: "skill", name: "Terraform", validFrom: "2020-04", fluencyTier: "proficient", lastPracticedAt: "2025-11", confidence: 0.8, evidenceRefs: ["doc:abc"] },
      opts,
    );
    expect(node).toMatchObject({
      validFrom: "2020-04",
      validTo: null,
      fluencyTier: "proficient",
      lastPracticedAt: "2025-11",
      confidence: 0.8,
      evidenceRefs: ["doc:abc"],
      confirmationState: "inferred",
      recordedAt: "2026-02-01T00:00:00.000Z",
      invalidatedAt: null,
    });
  });

  it("merges like attributes: null keeps, refs union, confirmation only rises, practice only moves later", () => {
    const opts = fresh();
    upsertCareerNode({ kind: "skill", name: "Go", fluencyTier: "working", lastPracticedAt: "2025-06", confidence: 0.5, evidenceRefs: ["a"], confirmationState: "owner_confirmed" }, opts);
    const node = upsertCareerNode(
      { kind: "skill", name: "Go", fluencyTier: null, lastPracticedAt: "2024-01", confidence: null, evidenceRefs: ["b", "a", " "], confirmationState: "proposed" },
      opts,
    );
    expect(node).toMatchObject({ fluencyTier: "working", lastPracticedAt: "2025-06", confidence: 0.5, evidenceRefs: ["a", "b"], confirmationState: "owner_confirmed" });
    expect(upsertCareerNode({ kind: "skill", name: "Go", lastPracticedAt: "2025-09-14" }, opts).lastPracticedAt).toBe("2025-09-14");
  });

  it("takes valid time from dated start/end attributes when none is given", () => {
    const node = upsertCareerNode({ kind: "role", name: "Staff Engineer", attributes: { start: "2019-02", end: "2023-08-31" } }, fresh());
    expect(node).toMatchObject({ validFrom: "2019-02", validTo: "2023-08-31" });
    expect(upsertCareerNode({ kind: "role", name: "Lead", attributes: { start: "early 2019" } }, fresh()).validFrom).toBeNull();
  });

  it("rejects bad dates, tiers, confidence and reversed ranges", () => {
    const opts = fresh();
    expect(() => upsertCareerNode({ kind: "skill", name: "Rust", validFrom: "last spring" }, opts)).toThrow(/ISO date/);
    expect(() => upsertCareerNode({ kind: "skill", name: "Rust", confidence: 1.5 }, opts)).toThrow(/between 0 and 1/);
    expect(() => upsertCareerNode({ kind: "skill", name: "Rust", fluencyTier: "guru" as never }, opts)).toThrow(/fluencyTier/);
    expect(() => upsertCareerNode({ kind: "skill", name: "Rust", validFrom: "2022", validTo: "2021-12" }, opts)).toThrow(/after validTo/);
    expect(listCareerNodes({}, opts)).toEqual([]);
  });
});

describe("bi-temporal reads", () => {
  it("filters by valid time at the precision the dates share", () => {
    const opts = fresh();
    upsertCareerNode({ kind: "role", name: "Engineer", validFrom: "2015", validTo: "2018-06" }, opts);
    upsertCareerNode({ kind: "role", name: "Architect", validFrom: "2018-07" }, opts);
    upsertCareerNode({ kind: "role", name: "Undated" }, opts);
    const at = (date: string) => listCareerNodes({ validAt: date }, opts).map((node) => node.name).sort();
    expect(at("2016-03-01")).toEqual(["Engineer", "Undated"]);
    expect(at("2018-06")).toEqual(["Engineer", "Undated"]);
    expect(at("2018")).toEqual(["Architect", "Engineer", "Undated"]);
    expect(at("2026-01-01")).toEqual(["Architect", "Undated"]);
  });

  it("supersedes a node without losing it, and answers what the graph believed when", () => {
    const opts = fresh();
    const old = upsertCareerNode({ kind: "certification", name: "Cloud Associate", validFrom: "2019" }, { ...opts, now: "2026-01-01T00:00:00.000Z" });
    const edgeTarget = upsertCareerNode({ kind: "skill", name: "AWS" }, opts);
    linkCareerNodes({ fromId: edgeTarget.id, toId: old.id, relation: "evidenced_by" }, opts);
    const { node, superseded } = supersedeCareerNode(old.id, { kind: "certification", name: "Cloud Professional", validFrom: "2022" }, { ...opts, now: "2026-03-01T00:00:00.000Z" });

    expect(superseded).toMatchObject({ id: old.id, invalidatedAt: "2026-03-01T00:00:00.000Z" });
    expect(node).toMatchObject({ supersedesId: old.id, invalidatedAt: null, recordedAt: "2026-03-01T00:00:00.000Z" });
    expect(getCareerNode(old.id, opts)).not.toBeNull();
    expect(listCareerEdges({ nodeId: old.id }, opts)).toHaveLength(1);

    const names = (filter: Parameters<typeof listCareerNodes>[0]) => listCareerNodes({ kind: "certification", ...filter }, opts).map((n) => n.name);
    expect(names({})).toEqual(["Cloud Associate", "Cloud Professional"]);
    expect(names({ current: true })).toEqual(["Cloud Professional"]);
    expect(names({ knownAt: "2026-02-01T00:00:00.000Z" })).toEqual(["Cloud Associate"]);
    expect(names({ knownAt: "2026-03-02T00:00:00.000Z" })).toEqual(["Cloud Professional"]);

    // Invalidating again keeps the first date; a node cannot replace itself.
    expect(invalidateCareerNode(old.id, {}, { ...opts, now: "2026-04-01T00:00:00.000Z" }).invalidatedAt).toBe("2026-03-01T00:00:00.000Z");
    expect(() => supersedeCareerNode(node.id, { kind: "certification", name: "Cloud Professional" }, opts)).toThrow(/same kind and name/);
    expect(() => invalidateCareerNode(9999, {}, opts)).toThrow(/No career node/);
  });

  it("invalidates an edge and merges v2 fields on re-link", () => {
    const opts = fresh();
    const a = upsertCareerNode({ kind: "methodology", name: "Event storming" }, opts);
    const b = upsertCareerNode({ kind: "domain", name: "Insurance claims" }, opts);
    const edge = linkCareerNodes({ fromId: a.id, toId: b.id, relation: "transfers_to", rationale: "Claims are event flows", bridgeRef: "onet:task/example", validFrom: "2021" }, opts);
    const again = linkCareerNodes({ fromId: a.id, toId: b.id, relation: "transfers_to", confirmationState: "owner_confirmed", evidenceRefs: ["call-2026-02"] }, opts);
    expect(again).toMatchObject({ id: edge.id, rationale: "Claims are event flows", bridgeRef: "onet:task/example", validFrom: "2021", confirmationState: "owner_confirmed", evidenceRefs: ["call-2026-02"] });
    invalidateCareerEdge(edge.id, opts);
    expect(listCareerEdges({ current: true }, opts)).toEqual([]);
    expect(listCareerEdges({}, opts)).toHaveLength(1);
  });
});

describe("freshness", () => {
  const NOW = "2026-06-30T00:00:00.000Z";

  it("follows the FSRS curve: 0.9 when the days equal the stability", () => {
    expect(retrievability(0, 365)).toBe(1);
    expect(retrievability(365, 365)).toBeCloseTo(0.9, 10);
    expect(retrievability(2000, 365)).toBeLessThan(retrievability(2000, 2190));
  });

  it("counts from the end of a partial date", () => {
    expect(new Date(endOfPeriod("2019")).toISOString()).toBe("2019-12-31T23:59:59.999Z");
    expect(new Date(endOfPeriod("2024-02")).toISOString()).toBe("2024-02-29T23:59:59.999Z");
    expect(new Date(endOfPeriod("2024-02-10")).toISOString()).toBe("2024-02-10T23:59:59.999Z");
  });

  it("decays faster for exposure than for architect, and marks rusty below the threshold", () => {
    const exposure = computeFreshness({ fluencyTier: "exposure", lastPracticedAt: "2025-06-30", validTo: null }, NOW);
    const architect = computeFreshness({ fluencyTier: "architect", lastPracticedAt: "2025-06-30", validTo: null }, NOW);
    expect(exposure).toMatchObject({ basis: "last_practiced_at", daysSince: 364, rusty: true, stabilityDays: 45 });
    expect(architect.rusty).toBe(false);
    expect(architect.score!).toBeGreaterThan(exposure.score!);
  });

  it("falls back to valid_to, and is unknown (never zero) with no date", () => {
    expect(computeFreshness({ fluencyTier: null, lastPracticedAt: null, validTo: "2025-06-29" }, NOW)).toMatchObject({ basis: "valid_to", daysSince: 365, score: 0.9 });
    expect(computeFreshness({ fluencyTier: "working", lastPracticedAt: null, validTo: null }, NOW)).toEqual({ score: null, rusty: null, basis: null, daysSince: null, stabilityDays: 365 });
    expect(computeFreshness({ fluencyTier: "rusty", lastPracticedAt: null, validTo: null }, NOW).rusty).toBe(true);
  });

  it("is part of the node detail", () => {
    const opts = fresh();
    const node = upsertCareerNode({ kind: "skill", name: "Kotlin", fluencyTier: "working", lastPracticedAt: "2025-06-30" }, opts);
    expect(getCareerNodeDetail(node.id, { ...opts, now: NOW })!.freshness).toMatchObject({ basis: "last_practiced_at", daysSince: 364 });
  });
});
