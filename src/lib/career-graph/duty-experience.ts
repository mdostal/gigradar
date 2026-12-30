import type { ExperienceLookup, RequirementCheck, RequirementStatus } from "../matching/duty-fit.js";
import type { DbOption } from "../store/gigs.js";
import { foldText, keyTokens } from "../store/text-key.js";
import { assessKnowledgeIn, loadKnowledgeSnapshot, type KnowledgeSnapshot, type KnowledgeStatus } from "./query.js";

/**
 * The owner's record, for duty fit (adjacent-role-fit, PANT-4309): answers
 * whether a requirement a listing names is on record, adjacent (only an
 * owner-confirmed transferable-experience link backs it) or not on record,
 * from the career graph and nothing else.
 *
 * A requirement counts as on record when the graph backs it the way
 * assessKnowledge() does (a node whose name covers every word of it), or,
 * for a longer phrase ("building Kafka pipelines"), when a node named
 * inside the phrase is backed. The graph is read once, on the first
 * check, and every answer is cached, so one lookup serves a whole scan
 * or re-assessment pass; build a new one per pass so later graph edits
 * are seen.
 */
export function experienceLookup(opts: DbOption = {}): ExperienceLookup {
  let snapshot: KnowledgeSnapshot | undefined;
  const cache = new Map<string, RequirementCheck>();
  const snap = () => (snapshot ??= loadKnowledgeSnapshot(opts));
  const assess = (text: string) => {
    const result = assessKnowledgeIn(text, snap(), opts);
    const source = result.direct[0]?.node.name ?? result.crossKnowledge[0]?.to.name;
    return { status: STATUS[result.status], source };
  };

  return {
    check(requirement: string): RequirementCheck {
      const key = keyTokens(foldText(requirement)).join(" ");
      const cached = cache.get(key);
      if (cached) return { ...cached, requirement };
      let best = assess(requirement);
      if (best.status !== "on-record") {
        const phrase = new Set(keyTokens(foldText(requirement)));
        for (const node of snap().nodes) {
          const nameTokens = keyTokens(foldText(node.name));
          if (!nameTokens.length || node.name.trim().length < 3) continue;
          if (!nameTokens.every((t) => phrase.has(t))) continue;
          const byNode = assess(node.name);
          if (RANK[byNode.status] > RANK[best.status]) best = byNode;
          if (best.status === "on-record") break;
        }
      }
      const check: RequirementCheck = { requirement, status: best.status, ...(best.source ? { source: best.source } : {}) };
      cache.set(key, check);
      return check;
    },
  };
}

const STATUS: Record<KnowledgeStatus, RequirementStatus> = {
  direct: "on-record",
  cross_knowledge: "adjacent",
  unknown: "not-on-record",
};

const RANK: Record<RequirementStatus, number> = { "not-on-record": 0, adjacent: 1, "on-record": 2 };
