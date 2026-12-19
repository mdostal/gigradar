import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { listApplicantAnswers } from "../store/answers.js";
import type { DbOption } from "../store/gigs.js";
import { getDefaultDataDir } from "../store/path.js";
import { applyProfileRules, PROFILE_RULE_CATEGORY, type ProfileRuleResult } from "./overrides.js";
import type { ProfileNode, ingestProfileDocuments } from "./tree.js";

type IngestResult = Awaited<ReturnType<typeof ingestProfileDocuments>>;
// `sources` is the run's registry rows; tree.json files written before PANT-2018 have none.
type ImportedProfile = Omit<IngestResult, "sources"> & Partial<Pick<IngestResult, "sources">>;
/** The imported tree with the owner's rules applied, and what each rule did. */
export type ProfileSnapshot = ImportedProfile & { rules: ProfileRuleResult[] };

export const profileDirectory = () => join(getDefaultDataDir(), "profile");

/**
 * The career tree as every reader sees it (the /profile page, the MCP
 * tools, draft generation): the tree the last import wrote, with the
 * owner's rules from answer memory applied on top. Null before the first
 * import.
 */
export async function readProfile(opts: DbOption = {}): Promise<ProfileSnapshot | null> {
  let imported: ImportedProfile;
  try {
    imported = JSON.parse(await readFile(join(profileDirectory(), "tree.json"), "utf8")) as ImportedProfile;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const stored = listApplicantAnswers(opts).filter((answer) => answer.category === PROFILE_RULE_CATEGORY);
  return { ...imported, ...applyProfileRules(imported.tree, stored) };
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]+/gu) ?? [];

export function searchProfile(snapshot: Pick<ProfileSnapshot, "tree"> | null, query: string, limit = 20) {
  if (!snapshot) return [];
  const terms = new Set(words(query));
  const matches: Array<{ employer?: string; node: ProfileNode; score: number }> = [];
  function visit(node: ProfileNode, employer?: string) {
    const nameTerms = new Set(words(node.name));
    const evidenceTerms = new Set(words(node.evidence.map((item) => item.passage).join(" ")));
    const score = [...terms].reduce((total, term) => total + (nameTerms.has(term) ? 3 : evidenceTerms.has(term) ? 1 : 0), 0);
    if (score) matches.push({ employer, node: { ...node, children: [] }, score });
    for (const child of node.children) visit(child, node.kind === "employer" ? node.name : employer);
  }
  for (const node of [...snapshot.tree.people, ...snapshot.tree.employers, ...snapshot.tree.other]) visit(node);
  return matches.sort((a, b) => b.score - a.score).slice(0, limit);
}
