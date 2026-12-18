import { expect, it } from "vitest";
import type { ProfileNode } from "@/lib/profile-ingestion/tree";
import { detailOf, findBranch, FIRST_EVIDENCE, summarize } from "../branch-data";

const ev = (n: number) => Array.from({ length: n }, (_, i) => ({ source: `doc-${i}.md`, offset: i, passage: `passage ${i}` }));
const node = (kind: string, name: string, evidence = 0, children: ProfileNode[] = []): ProfileNode =>
  ({ kind, name, evidence: ev(evidence), children, dates: [] }) as unknown as ProfileNode;

const root = node("employer", "Example Labs", 12, [node("role", "Widget Lead", 2)]);
const tree = [root];

it("summarizes a branch without its evidence", () => {
  expect(summarize(root)).toEqual({ key: "employer:Example Labs", name: "Example Labs", kind: "employer", childCount: 1, evidenceCount: 12 });
});

it("finds a nested branch by its key path", () => {
  expect(findBranch(tree, ["employer:Example Labs", "role:Widget Lead"])?.name).toBe("Widget Lead");
  expect(findBranch(tree, ["employer:Nope"])).toBeNull();
});

it("sends the first passages and the total, or all of them on request", () => {
  const first = detailOf(root, FIRST_EVIDENCE);
  expect(first.evidence).toHaveLength(FIRST_EVIDENCE);
  expect(first.evidenceTotal).toBe(12);
  expect(first.children).toEqual([{ key: "role:Widget Lead", name: "Widget Lead", kind: "role", childCount: 0, evidenceCount: 2 }]);
  expect(detailOf(root, Number.POSITIVE_INFINITY).evidence).toHaveLength(12);
});
