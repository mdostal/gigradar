import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getDefaultDataDir } from "../store/path.js";
import type { ProfileNode, ingestProfileDocuments } from "./tree.js";

type ProfileSnapshot = Awaited<ReturnType<typeof ingestProfileDocuments>>;

export const profileDirectory = () => join(getDefaultDataDir(), "profile");

export async function readProfile(): Promise<ProfileSnapshot | null> {
  try {
    return JSON.parse(await readFile(join(profileDirectory(), "tree.json"), "utf8")) as ProfileSnapshot;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+#.-]+/gu) ?? [];

export function searchProfile(snapshot: ProfileSnapshot | null, query: string, limit = 20) {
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
