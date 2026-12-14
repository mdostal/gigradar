// The career tree end to end over MCP (PANT-1849): a folder of mixed files
// is imported, then read, searched and corrected through the tools. Every
// person, company and date here is invented.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listConfirmedDraftAnswers } from "../../lib/content/answer-sources.js";
import { ingestProfileCorpus } from "../../lib/profile-ingestion/corpus.js";
import type { ProfileSnapshot } from "../../lib/profile-ingestion/profile-store.js";
import type { ProfileClaim } from "../../lib/profile-ingestion/tree.js";
import { callTool, parseJsonResult, useIsolatedGigradarHome } from "./mcp-test-helpers.js";

useIsolatedGigradarHome();

let corpus: string;
beforeEach(() => {
  corpus = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-corpus-test-"));
  fs.mkdirSync(path.join(corpus, "old"));
  fs.writeFileSync(path.join(corpus, "old", "resume-2019.txt"), "Rowan Achterberg\nDispatch Engineer, Kestrel Haulage Ltd, 2012 to 2016\n");
  fs.writeFileSync(path.join(corpus, "resume-2026.md"), "# Rowan Achterberg\nDispatch Engineer, Kestrel Haulage, 2013 to 2017\n");
  fs.writeFileSync(path.join(corpus, "Positions.csv"), 'Company Name,Title,Started On,Finished On\n"Kestrel Haulage, Inc.",Route Planner,Jan 2017,Dec 2018\n');
  fs.writeFileSync(path.join(corpus, "Skills.csv"), "Name\nRoute optimisation\n");
  fs.writeFileSync(path.join(corpus, "scan.pdf"), "this is not a pdf");
  fs.writeFileSync(path.join(corpus, "photo.png"), "ignored");
});
afterEach(() => fs.rmSync(corpus, { recursive: true, force: true }));

const extract = vi.fn(async (text: string): Promise<ProfileClaim[]> =>
  text.split("\n").flatMap((line): ProfileClaim[] => {
    const role = /^(Dispatch Engineer), (Kestrel Haulage(?: Ltd)?), (\d{4}) to (\d{4})$/.exec(line);
    if (role) return [{ kind: "role", name: role[1]!, employer: role[2]!, start: role[3]!, end: role[4]!, passage: line }];
    return line.endsWith("Rowan Achterberg") ? [{ kind: "person", name: "Rowan Achterberg", employer: null, start: null, end: null, passage: "Rowan Achterberg" }] : [];
  }));

it("imports a folder past a bad file, serves the tree, and applies a saved rule without a second import", async () => {
  extract.mockClear();
  const first = await ingestProfileCorpus([corpus], [], [], extract);
  expect(first.failures).toEqual([{ source: path.join(corpus, "scan.pdf"), stage: "read", reason: expect.any(String) }]);
  // The two resumes go to the extractor; the LinkedIn files are parsed directly.
  expect(extract).toHaveBeenCalledTimes(2);

  const tree = parseJsonResult(await callTool("get_profile_tree")) as ProfileSnapshot;
  expect(tree.rules).toEqual([]);
  // Three spellings (Ltd, none, ", Inc.") across three files are one employer.
  expect(tree.tree.employers).toHaveLength(1);
  const kestrel = tree.tree.employers[0]!;
  expect(new Set(kestrel.evidence.map((item) => path.basename(item.source)))).toEqual(new Set(["resume-2019.txt", "resume-2026.md", "Positions.csv"]));
  expect(kestrel.children.map((node) => node.name).sort()).toEqual(["Dispatch Engineer", "Route Planner"]);
  expect(kestrel.children.find((node) => node.name === "Dispatch Engineer")!.dates).toHaveLength(2);
  expect(tree.tree.other.map((node) => node.name)).toEqual(["Route optimisation"]);

  const hits = parseJsonResult(await callTool("search_profile", { query: "dispatch engineer" })) as Array<{ employer?: string; node: { name: string; evidence: unknown[] } }>;
  expect(hits[0]).toMatchObject({ employer: kestrel.name, node: { name: "Dispatch Engineer" } });
  expect(hits[0]!.node.evidence).toHaveLength(2);

  // A second run over the unchanged folder asks the extractor nothing.
  extract.mockClear();
  const second = await ingestProfileCorpus([corpus], [], [], extract);
  expect(extract).not.toHaveBeenCalled();
  expect(second.cacheHits).toBe(4);
  expect(second.tree).toEqual(first.tree);

  const saved = parseJsonResult(await callTool("save_profile_rule", {
    topic: "Kestrel dispatch dates",
    statement: "I was Dispatch Engineer at Kestrel Haulage from 2013 to 2016.",
    rule: { op: "set-dates", kind: "role", name: "Dispatch Engineer", employer: "Kestrel Haulage", start: "2013", end: "2016" },
    source: "owner",
  }));
  expect(saved).toMatchObject({ topic: "kestrel-dispatch-dates", matched: 1 });

  const after = parseJsonResult(await callTool("search_profile", { query: "dispatch engineer" })) as Array<{ node: { dates: unknown[]; supersededDates: unknown[]; overrides: unknown[] } }>;
  expect(after[0]!.node.dates).toEqual([{ start: "2013", end: "2016", evidence: [], override: "kestrel-dispatch-dates" }]);
  expect(after[0]!.node.supersededDates).toHaveLength(2);
  expect(after[0]!.node.overrides).toEqual([{ topic: "kestrel-dispatch-dates", statement: "I was Dispatch Engineer at Kestrel Haulage from 2013 to 2016." }]);

  // The rule survives a re-import, which rewrites tree.json from the documents.
  await ingestProfileCorpus([corpus], [], [], extract);
  const reread = parseJsonResult(await callTool("get_profile_tree")) as ProfileSnapshot;
  expect(reread.rules).toMatchObject([{ topic: "kestrel-dispatch-dates", matched: 1 }]);

  // The rule is in answer memory, but is never offered as a form answer.
  const all = parseJsonResult(await callTool("list_answers")) as { answers: Array<{ topic: string; category: string }> };
  expect(all.answers).toMatchObject([{ topic: "kestrel-dispatch-dates", category: "profile-rule" }]);
  const recalled = parseJsonResult(await callTool("list_answers", { query: "When were you a dispatch engineer at Kestrel Haulage?" })) as { answers: unknown[] };
  expect(recalled.answers).toEqual([]);
  expect(listConfirmedDraftAnswers()).toEqual([]);
});

it("refuses a rule that is not one of the known shapes", async () => {
  const result = await callTool("save_profile_rule", { topic: "x", statement: "Fix it.", rule: { op: "set-dates", name: "Dispatch Engineer" } });
  expect(result.isError).toBe(true);
  expect(parseJsonResult(await callTool("list_answers"))).toEqual({ answers: [], total: 0, nextCursor: null });
});
