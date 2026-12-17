"use server";

import { readProfile } from "@/lib/profile-ingestion/profile-store";
import { detailOf, findBranch, FIRST_EVIDENCE, type BranchDetail } from "./branch-data";

/** One branch of the career tree, loaded when the person opens it. */
export async function loadProfileBranchAction(path: string[], showAllEvidence = false): Promise<BranchDetail | null> {
  const snapshot = await readProfile();
  if (!snapshot) return null;
  const node = findBranch([...snapshot.tree.people, ...snapshot.tree.employers, ...snapshot.tree.other], path);
  return node ? detailOf(node, showAllEvidence ? Number.POSITIVE_INFINITY : FIRST_EVIDENCE) : null;
}
