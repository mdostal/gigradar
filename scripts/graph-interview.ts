// npm run graph:interview -- [--node id] [--limit n]
// The Career Knowledge Graph deep dive (PANT-2011): asks the next unanswered
// facet of each project (then employers, clients) and records the answer.
// Enter answers the question, "s" skips a facet that does not apply, "q" quits.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { nextDeepDiveQuestions, recordDeepDiveAnswer, type DeepDiveAnswerInput } from "../src/lib/career-graph/interview.js";

const { values } = parseArgs({ options: { node: { type: "string" }, limit: { type: "string" } } });
const nodeId = values.node ? Number(values.node) : undefined;
const limit = values.limit ? Number(values.limit) : 50;
const list = (text: string) => text.split(",").map((part) => part.trim()).filter(Boolean);

const rl = createInterface({ input: stdin, output: stdout });
try {
  const questions = nextDeepDiveQuestions({ nodeId, limit });
  if (!questions.length) console.log("Nothing left to ask: every deep-dive facet is answered or skipped.");
  let answered = 0;
  for (const q of questions) {
    console.log(`\n[${q.nodeKind} #${q.nodeId}] ${q.nodeName} — ${q.facet}`);
    if (q.known.summary) console.log(`  known: ${q.known.summary}`);
    if (q.known.linked.length) console.log(`  linked: ${q.known.linked.slice(0, 8).join("; ")}`);
    const answer = (await rl.question(`${q.question}\n> `)).trim();
    if (answer.toLowerCase() === "q") break;
    if (!answer) continue;
    const input: DeepDiveAnswerInput = { nodeId: q.nodeId, facet: q.facet, source: "deep-dive:cli" };
    if (answer.toLowerCase() === "s") input.skip = true;
    else {
      input.answer = answer;
      if (q.facet === "stack") {
        const skills = list(await rl.question("  skills, comma separated (name@version), blank for none: "));
        input.skills = skills.map((item) => {
          const [name, version] = item.split("@");
          return { name: name!.trim(), version: version?.trim() || undefined };
        });
      }
      if (q.facet === "links") input.links = list(await rl.question("  URLs, comma separated: ")).map((url) => ({ url }));
      if (q.facet === "outcomes") input.outcomes = list(await rl.question("  outcomes with numbers, separated by ';' (blank for none): ").then((t) => t.replace(/;/g, ",")));
      if (q.facet === "domain") {
        input.domains = list(await rl.question("  domains the work was in, comma separated: ")).map((name) => ({ name }));
        for (const name of list(await rl.question("  domains it transfers to, comma separated: "))) {
          const rationale = (await rl.question(`  why does it transfer to ${name}? `)).trim();
          if (rationale) input.domains.push({ name, transferable: true, rationale });
        }
      }
    }
    try {
      recordDeepDiveAnswer(input);
      answered++;
    } catch (error) {
      console.error(`  not saved: ${(error as Error).message}`);
    }
  }
  console.log(`\nSaved ${answered} answer(s).`);
} finally {
  rl.close();
}
