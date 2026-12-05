// Ground-truth rules over the career tree (PANT-1849). Every person,
// company and date here is invented.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyProfileRules, parseProfileRule, type ProfileRule, type StoredProfileRule } from "../overrides.js";
import { ingestProfileDocuments, type ProfileClaim, type ProfileTree } from "../tree.js";

const OLD_RESUME = [
  "Juniper Marlowe-Okafor",
  "Platform Lead, Halcyon Freight Inc., 2014 to 2018",
  "Integration Consultant, Tessellate Systems, 2011 to 2014",
  "Staff Engineer at Brightwater Labs, 2018 to 2020",
  "Skills: Fortran",
].join("\n");
const NEW_RESUME = [
  "Juniper Marlowe-Okafor",
  "Platform Lead, Halcyon Freight, 2015 to 2019",
  "Integration Consultant (Tessellate Systems engagement), Corvid Partners LLC, 2011 to 2014",
  "Staff Engineer at Lumen Arc (formerly Brightwater Labs), 2018 to 2021",
].join("\n");

const claim = (passage: string, kind: ProfileClaim["kind"], name: string, employer: string | null, start: string | null, end: string | null): ProfileClaim =>
  ({ kind, name, employer, start, end, passage });

const CLAIMS: Record<string, ProfileClaim[]> = {
  [OLD_RESUME]: [
    claim("Juniper Marlowe-Okafor", "person", "Juniper Marlowe-Okafor", null, null, null),
    claim("Platform Lead, Halcyon Freight Inc., 2014 to 2018", "role", "Platform Lead", "Halcyon Freight Inc.", "2014", "2018"),
    claim("Integration Consultant, Tessellate Systems, 2011 to 2014", "role", "Integration Consultant", "Tessellate Systems", "2011", "2014"),
    claim("Staff Engineer at Brightwater Labs, 2018 to 2020", "role", "Staff Engineer", "Brightwater Labs", "2018", "2020"),
    claim("Skills: Fortran", "skill", "Fortran", null, null, null),
  ],
  [NEW_RESUME]: [
    claim("Juniper Marlowe-Okafor", "person", "Juniper Marlowe-Okafor", null, null, null),
    claim("Platform Lead, Halcyon Freight, 2015 to 2019", "role", "Platform Lead", "Halcyon Freight", "2015", "2019"),
    claim("Integration Consultant (Tessellate Systems engagement), Corvid Partners LLC, 2011 to 2014", "role", "Integration Consultant", "Corvid Partners LLC", "2011", "2014"),
    claim("Staff Engineer at Lumen Arc (formerly Brightwater Labs), 2018 to 2021", "role", "Staff Engineer", "Lumen Arc", "2018", "2021"),
  ],
};

async function importedTree(): Promise<ProfileTree> {
  const dir = await mkdtemp(join(tmpdir(), "gigradar-overrides-test-"));
  try {
    const { tree, failures } = await ingestProfileDocuments(
      [
        { source: "resume-2019.txt", load: async () => OLD_RESUME },
        { source: "resume-2026.txt", load: async () => NEW_RESUME },
      ],
      dir,
      async (text) => CLAIMS[text] ?? [],
    );
    expect(failures).toEqual([]);
    return tree;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const stored = (topic: string, question: string, rule: ProfileRule): StoredProfileRule => ({ topic, question, answer: JSON.stringify(rule), source: "owner" });
const names = (tree: ProfileTree) => tree.employers.map((node) => node.name).sort();

const RULES: StoredProfileRule[] = [
  stored("lumen-arc-rename", "Brightwater Labs renamed itself Lumen Arc; it is one employer.", { op: "same-employer", names: ["Brightwater Labs"], as: "Lumen Arc" }),
  stored("tessellate-was-a-client", "I was never employed by Tessellate Systems. They were a client I served through Corvid Partners.", {
    op: "not-employer", name: "Tessellate Systems", kind: "client", under: "Corvid Partners",
  }),
  stored("halcyon-dates", "I led the platform team at Halcyon Freight from March 2015 to June 2019.", {
    op: "set-dates", kind: "role", name: "Platform Lead", employer: "Halcyon Freight", start: "2015-03", end: "2019-06",
  }),
  stored("staff-title", "My title at Lumen Arc was Principal Engineer.", { op: "rename", kind: "role", from: "Staff Engineer", to: "Principal Engineer", employer: "Lumen Arc" }),
  stored("no-fortran", "I do not claim Fortran.", { op: "remove", kind: "skill", name: "Fortran" }),
];

describe("career tree from an old and a current resume", () => {
  it("merges an employer's spellings without any rule, and keeps both resumes' dates and passages", async () => {
    const tree = await importedTree();
    expect(names(tree)).toEqual(["Brightwater Labs", "Corvid Partners LLC", "Halcyon Freight Inc.", "Lumen Arc", "Tessellate Systems"]);
    const halcyon = tree.employers.find((node) => node.name.startsWith("Halcyon"))!;
    expect(halcyon.evidence.map((item) => item.source)).toEqual(["resume-2019.txt", "resume-2026.txt"]);
    const lead = halcyon.children[0]!;
    expect(lead.dates.map(({ start, end }) => `${start}-${end}`)).toEqual(["2014-2018", "2015-2019"]);
  });

  it("traces every node to a file and a passage found at the recorded offset", async () => {
    const tree = await importedTree();
    const text: Record<string, string> = { "resume-2019.txt": OLD_RESUME, "resume-2026.txt": NEW_RESUME };
    let checked = 0;
    const visit = (nodes: ProfileTree["employers"]) => {
      for (const node of nodes) {
        expect(node.evidence.length, node.name).toBeGreaterThan(0);
        for (const { source, passage, offset } of node.evidence) {
          expect(text[source]!.slice(offset, offset + passage.length)).toBe(passage);
          checked++;
        }
        visit(node.children);
      }
    };
    visit([...tree.people, ...tree.employers, ...tree.other]);
    expect(checked).toBeGreaterThan(10);
  });
});

describe("owner rules", () => {
  it("honours every rule over what the documents say", async () => {
    const imported = await importedTree();
    const before = structuredClone(imported);
    const { tree, rules } = applyProfileRules(imported, RULES);
    expect(imported).toEqual(before);
    expect(rules.map(({ topic, matched, problem }) => ({ topic, matched, problem }))).toEqual([
      { topic: "lumen-arc-rename", matched: 2, problem: undefined },
      { topic: "tessellate-was-a-client", matched: 1, problem: undefined },
      { topic: "halcyon-dates", matched: 1, problem: undefined },
      { topic: "staff-title", matched: 1, problem: undefined },
      { topic: "no-fortran", matched: 1, problem: undefined },
    ]);

    // One node per real employer.
    expect(names(tree)).toEqual(["Corvid Partners LLC", "Halcyon Freight Inc.", "Lumen Arc"]);

    // The renamed company is one employer holding both resumes' passages, and the title the owner gave.
    const lumen = tree.employers.find((node) => node.name === "Lumen Arc")!;
    expect(lumen.evidence.map((item) => item.source)).toEqual(["resume-2026.txt", "resume-2019.txt"]);
    expect(lumen.children.map((node) => node.name)).toEqual(["Principal Engineer"]);
    expect(lumen.children[0]!.evidence).toHaveLength(2);
    expect(lumen.overrides).toEqual([{ topic: "lumen-arc-rename", statement: "Brightwater Labs renamed itself Lumen Arc; it is one employer." }]);

    // The client is under the real employer, with its role merged into that employer's role.
    const corvid = tree.employers.find((node) => node.name === "Corvid Partners LLC")!;
    expect(corvid.children.map((node) => `${node.kind}:${node.name}`).sort()).toEqual(["client:Tessellate Systems", "role:Integration Consultant"]);
    const consultant = corvid.children.find((node) => node.kind === "role")!;
    expect(consultant.evidence.map((item) => item.source).sort()).toEqual(["resume-2019.txt", "resume-2026.txt"]);
    expect(corvid.children.find((node) => node.kind === "client")!.overrides?.[0]?.topic).toBe("tessellate-was-a-client");

    // The owner's dates replace both resumes' dates, which stay visible as superseded.
    const lead = tree.employers.find((node) => node.name.startsWith("Halcyon"))!.children[0]!;
    expect(lead.dates).toEqual([{ start: "2015-03", end: "2019-06", evidence: [], override: "halcyon-dates" }]);
    expect(lead.supersededDates?.map(({ start, end }) => `${start}-${end}`)).toEqual(["2014-2018", "2015-2019"]);
    expect(lead.evidence).toHaveLength(2);

    expect(tree.other.map((node) => node.name)).not.toContain("Fortran");
  });

  it("applies the same rules to a later import that reports different dates", async () => {
    const imported = await importedTree();
    const lead = imported.employers.find((node) => node.name.startsWith("Halcyon"))!.children[0]!;
    lead.dates.push({ start: "2013", end: "2020", evidence: [{ source: "bio.md", passage: "2013 to 2020", offset: 0 }] });
    const { tree } = applyProfileRules(imported, RULES);
    const after = tree.employers.find((node) => node.name.startsWith("Halcyon"))!.children[0]!;
    expect(after.dates.map(({ start, end }) => `${start}-${end}`)).toEqual(["2015-03-2019-06"]);
    expect(after.supersededDates).toHaveLength(3);
  });

  it("lists a rule that matched nothing or cannot be read instead of dropping it", async () => {
    const { tree, rules } = applyProfileRules(await importedTree(), [
      stored("typo", "Zephyr Works is the same as Zephyr.", { op: "same-employer", names: ["Zephyr Works"], as: "Zephyr" }),
      { topic: "prose", question: "I never worked at Tessellate.", answer: "They were a client." },
      { topic: "bad-shape", question: "Fix dates.", answer: JSON.stringify({ op: "set-dates", name: "Platform Lead" }) },
    ]);
    expect(names(tree)).toHaveLength(5);
    expect(rules[0]).toMatchObject({ topic: "typo", matched: 0 });
    expect(rules[0]!.problem).toBeUndefined();
    expect(rules[1]).toMatchObject({ topic: "prose", rule: null, problem: "a profile rule must be a JSON object" });
    expect(rules[2]!.problem).toMatch(/^not a valid profile rule: /);
  });

  it("rejects a rule with an unknown field", () => {
    expect(() => parseProfileRule(JSON.stringify({ op: "remove", kind: "skill", name: "X", force: true }))).toThrow(/not a valid profile rule/);
  });
});
