// Ground-truth rules for the career tree (PANT-1849).
//
// The tree built from documents (tree.ts) repeats whatever the documents
// say, including what an old resume got wrong. The owner corrects it with
// rules, and a rule always wins over the documents.
//
// A rule is a row in answer memory (src/lib/apply/answer-memory.ts) with
// category "profile-rule": `question` is the owner's statement in plain
// words, `answer` is the rule as JSON. Keeping rules there means they are
// viewed, edited, dated and deleted like any other saved answer, and are
// copied to a configured memory backend the same way.
//
// Rules are applied each time the tree is read (profile-store.ts), never
// written into tree.json: a rule saved or removed after an import takes
// effect on the next read, and a re-import cannot undo one.
import { z } from "zod";
import { addEvidence, profileNameKey, type ProfileDates, type ProfileNode, type ProfileTree } from "./tree.js";

export const PROFILE_RULE_CATEGORY = "profile-rule";

const name = z.string().trim().min(1);
const date = z.string().trim().min(1).nullable();
const childKind = z.enum(["role", "client", "project", "skill"]);
const anyKind = z.enum(["person", "employer", "role", "client", "project", "skill"]);

export const profileRuleSchema = z.discriminatedUnion("op", [
  /** Several spellings (or a renamed company) are one employer, shown as `as`. */
  z.object({ op: z.literal("same-employer"), names: z.array(name).min(1), as: name }).strict(),
  /** `name` was never an employer: it becomes a `kind` under the real employer `under`, and takes its roles there. */
  z.object({ op: z.literal("not-employer"), name, kind: childKind.exclude(["role"]), under: name }).strict(),
  /** The dates of one node. `employer` narrows a role, client, project or skill to one employer. */
  z.object({ op: z.literal("set-dates"), kind: anyKind, name, employer: name.optional(), start: date, end: date }).strict(),
  z.object({ op: z.literal("rename"), kind: anyKind, from: name, to: name, employer: name.optional() }).strict(),
  /** A claim that is wrong and should not appear at all. */
  z.object({ op: z.literal("remove"), kind: anyKind, name, employer: name.optional() }).strict(),
]);
export type ProfileRule = z.infer<typeof profileRuleSchema>;

/** A saved rule as answer memory holds it. */
export interface StoredProfileRule {
  topic: string;
  /** The owner's statement, in plain words. */
  question: string;
  /** The rule as JSON. */
  answer: string;
  source?: string | null;
  updatedAt?: string;
}

/** What became of one rule on this read. A rule that matched nothing or could not be read is listed, never dropped. */
export interface ProfileRuleResult {
  topic: string;
  statement: string;
  source: string | null;
  updatedAt: string | null;
  rule: ProfileRule | null;
  /** Nodes the rule changed. Zero means nothing in the tree matched it. */
  matched: number;
  problem?: string;
}

export function parseProfileRule(text: string): ProfileRule {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("a profile rule must be a JSON object");
  }
  const parsed = profileRuleSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("not a valid profile rule: " + parsed.error.issues.map((issue) => `${issue.path.join(".") || "rule"}: ${issue.message}`).join("; "));
  }
  return parsed.data;
}

const ORDER: ProfileRule["op"][] = ["same-employer", "not-employer", "rename", "set-dates", "remove"];

function mark(node: ProfileNode, topic: string, statement: string) {
  node.overrides ??= [];
  if (!node.overrides.some((item) => item.topic === topic)) node.overrides.push({ topic, statement });
}

function mergeDates(into: ProfileDates[], from: ProfileDates[]) {
  for (const entry of from) {
    const same = into.find((item) => item.start === entry.start && item.end === entry.end && item.override === entry.override);
    if (same) for (const evidence of entry.evidence) addEvidence(same.evidence, evidence);
    else into.push(entry);
  }
}

/** Folds `from` into `into`: evidence, dates and children, with children of one name merged in turn. */
function mergeNode(into: ProfileNode, from: ProfileNode) {
  for (const evidence of from.evidence) addEvidence(into.evidence, evidence);
  if (into.dates.some((entry) => entry.override)) mergeDates((into.supersededDates ??= []), from.dates);
  else mergeDates(into.dates, from.dates);
  if (from.supersededDates) mergeDates((into.supersededDates ??= []), from.supersededDates);
  for (const override of from.overrides ?? []) mark(into, override.topic, override.statement);
  for (const child of from.children) insert(into.children, child);
}

function insert(nodes: ProfileNode[], node: ProfileNode): ProfileNode {
  const key = profileNameKey(node.kind, node.name);
  const existing = nodes.find((item) => item.kind === node.kind && profileNameKey(item.kind, item.name) === key);
  if (!existing) {
    nodes.push(node);
    return node;
  }
  mergeNode(existing, node);
  return existing;
}

function take(nodes: ProfileNode[], kind: ProfileNode["kind"], key: string): ProfileNode[] {
  const taken: ProfileNode[] = [];
  for (let index = nodes.length - 1; index >= 0; index--) {
    const node = nodes[index]!;
    if (node.kind === kind && profileNameKey(kind, node.name) === key) taken.unshift(...nodes.splice(index, 1));
  }
  return taken;
}

function employer(tree: ProfileTree, employerName: string): ProfileNode {
  const key = profileNameKey("employer", employerName);
  return tree.employers.find((node) => profileNameKey("employer", node.name) === key)
    ?? insert(tree.employers, { kind: "employer", name: employerName, evidence: [], children: [], dates: [] });
}

/** The lists a node of `kind` can sit in, narrowed to one employer when the rule names one. */
function lists(tree: ProfileTree, kind: ProfileNode["kind"], employerName?: string): ProfileNode[][] {
  if (kind === "person") return [tree.people];
  if (kind === "employer") return [tree.employers];
  if (employerName) {
    const key = profileNameKey("employer", employerName);
    return tree.employers.filter((node) => profileNameKey("employer", node.name) === key).map((node) => node.children);
  }
  return [tree.other, ...tree.employers.map((node) => node.children)];
}

function apply(tree: ProfileTree, rule: ProfileRule, topic: string, statement: string): number {
  let matched = 0;
  switch (rule.op) {
    case "same-employer": {
      const target = profileNameKey("employer", rule.as);
      const keys = new Set([target, ...rule.names.map((item) => profileNameKey("employer", item))]);
      const found = [...keys].flatMap((key) => take(tree.employers, "employer", key));
      if (!found.length) return 0;
      const kept = found.find((node) => profileNameKey("employer", node.name) === target) ?? found[0]!;
      kept.name = rule.as;
      for (const node of found) if (node !== kept) mergeNode(kept, node);
      mark(insert(tree.employers, kept), topic, statement);
      return found.length;
    }
    case "not-employer": {
      const wrong = take(tree.employers, "employer", profileNameKey("employer", rule.name));
      if (!wrong.length) return 0;
      const real = employer(tree, rule.under);
      for (const node of wrong) {
        const children = node.children;
        const moved = insert(real.children, { ...node, kind: rule.kind, children: [] });
        mark(moved, topic, statement);
        for (const child of children) mark(insert(real.children, child), topic, statement);
      }
      mark(real, topic, statement);
      return wrong.length;
    }
    case "rename": {
      for (const list of lists(tree, rule.kind, rule.employer)) {
        for (const node of take(list, rule.kind, profileNameKey(rule.kind, rule.from))) {
          node.name = rule.to;
          mark(insert(list, node), topic, statement);
          matched++;
        }
      }
      return matched;
    }
    case "set-dates": {
      const key = profileNameKey(rule.kind, rule.name);
      for (const list of lists(tree, rule.kind, rule.employer)) {
        for (const node of list) {
          if (node.kind !== rule.kind || profileNameKey(node.kind, node.name) !== key) continue;
          const reported = node.dates.filter((entry) => !entry.override);
          if (reported.length) mergeDates((node.supersededDates ??= []), reported);
          node.dates = [{ start: rule.start, end: rule.end, evidence: [], override: topic }];
          mark(node, topic, statement);
          matched++;
        }
      }
      return matched;
    }
    case "remove": {
      for (const list of lists(tree, rule.kind, rule.employer)) matched += take(list, rule.kind, profileNameKey(rule.kind, rule.name)).length;
      return matched;
    }
  }
}

/**
 * The tree with every rule applied, and what each rule did. The input is
 * not changed. Rules run in a fixed order (merge employers, move
 * non-employers, rename, set dates, remove), so a later kind of rule sees
 * the names an earlier one produced.
 */
export function applyProfileRules(tree: ProfileTree, stored: readonly StoredProfileRule[]): { tree: ProfileTree; rules: ProfileRuleResult[] } {
  const result = structuredClone(tree);
  const rules: ProfileRuleResult[] = stored.map((row) => {
    const base = { topic: row.topic, statement: row.question, source: row.source ?? null, updatedAt: row.updatedAt ?? null };
    try {
      return { ...base, rule: parseProfileRule(row.answer), matched: 0 };
    } catch (error) {
      return { ...base, rule: null, matched: 0, problem: (error as Error).message };
    }
  });
  const ordered = rules.filter((item) => item.rule).sort((a, b) => ORDER.indexOf(a.rule!.op) - ORDER.indexOf(b.rule!.op) || a.topic.localeCompare(b.topic));
  for (const item of ordered) item.matched = apply(result, item.rule!, item.topic, item.statement);
  return { tree: result, rules };
}
