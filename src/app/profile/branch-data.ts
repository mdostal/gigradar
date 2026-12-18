import type { ProfileNode } from "@/lib/profile-ingestion/tree";

// The career tree is large (thousands of nodes, tens of thousands of evidence
// passages). Rendering it all on the server made /profile a 31 MB page, so the
// page sends branch summaries only and each branch loads its detail when opened.

export type BranchSummary = { key: string; name: string; kind: string; childCount: number; evidenceCount: number };
export type BranchDates = { start: string | null; end: string | null; sources: number; override: boolean };
export type BranchDetail = {
  overrides: { topic: string; statement: string }[];
  dates: BranchDates[];
  supersededDates: BranchDates[];
  evidence: { source: string; offset: number; passage: string }[];
  evidenceTotal: number;
  children: BranchSummary[];
};

/** Passages shown when a branch first opens; "Show all" asks for the rest. */
export const FIRST_EVIDENCE = 5;

export const branchKey = (node: Pick<ProfileNode, "kind" | "name">) => `${node.kind}:${node.name}`;

export function summarize(node: ProfileNode): BranchSummary {
  return { key: branchKey(node), name: node.name, kind: node.kind, childCount: node.children.length, evidenceCount: node.evidence.length };
}

/** Walks `path` (branch keys from a root) and returns that node, or null. */
export function findBranch(roots: ProfileNode[], path: string[]): ProfileNode | null {
  let level = roots;
  let found: ProfileNode | null = null;
  for (const key of path) {
    found = level.find((node) => branchKey(node) === key) ?? null;
    if (!found) return null;
    level = found.children;
  }
  return found;
}

export function detailOf(node: ProfileNode, evidenceLimit: number): BranchDetail {
  const dates = (list: ProfileNode["dates"] | undefined): BranchDates[] =>
    (list ?? []).map(({ start, end, evidence, override }) => ({
      start: start ?? null,
      end: end ?? null,
      sources: evidence.length,
      override: Boolean(override),
    }));
  return {
    overrides: (node.overrides ?? []).map(({ topic, statement }) => ({ topic, statement })),
    dates: dates(node.dates),
    supersededDates: dates(node.supersededDates),
    evidence: node.evidence.slice(0, evidenceLimit).map(({ source, offset, passage }) => ({ source, offset, passage })),
    evidenceTotal: node.evidence.length,
    children: node.children.map(summarize),
  };
}
