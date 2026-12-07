// npm run graph:interview -- [--node id | --topic text | --resume id] [--list]
// The live career interviewer (PANT-2019): a multi-turn conversation over the
// Career Knowledge Graph that opens with what the graph already holds and
// asks only about its thin spots, following up on numbers, why, alternatives
// and failure modes. Every answer is saved to the graph as you give it, and
// the "Saved to graph" lines show what changed.
//
// At the prompt: type your answer, or
//   s            skip (the question won't come back; never read as a no)
//   n <answer>   answer and move on (no follow-up on this facet)
//   (piped input works too: one line per prompt, end of input quits)
//   /undo        take back your last answer (its graph changes are undone)
//   /topics      list suggested topics
//   /switch <n>  switch to suggestion n, or /switch <free text>
//   /pause       pause this interview and quit
//   /done [note] complete this interview
//   q            quit (the interview stays open; resume with --resume)
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import {
  completeCareerInterview,
  continueCareerInterview,
  listCareerInterviews,
  pauseCareerInterview,
  startCareerInterview,
  suggestInterviewTopics,
  switchCareerInterviewTopic,
  type InterviewExtraction,
  type InterviewQuestion,
  type InterviewState,
  type InterviewTopicSuggestion,
} from "../src/lib/career-graph/live-interview.js";
import type { CareerNodeKind } from "../src/lib/store/career-graph.js";
import { getActiveInterviewSession } from "../src/lib/store/career-interviews.js";

const { values } = parseArgs({ options: { node: { type: "string" }, topic: { type: "string" }, resume: { type: "string" }, list: { type: "boolean" } } });
const list = (text: string) => text.split(",").map((part) => part.trim()).filter(Boolean);

if (values.list) {
  for (const item of listCareerInterviews()) {
    console.log(`#${item.session.id} [${item.session.status}] ${item.session.topic}: ${item.ownerTurns} answer(s), ${item.graphChanges} graph change(s)`);
    if (item.pendingQuestion) console.log(`    waiting on: ${item.pendingQuestion}`);
  }
  process.exit(0);
}

// A buffered reader rather than readline/promises' question(), which drops
// lines that arrive before it is called (piped or pasted input). End of input
// reads as "q".
const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
const pending: string[] = [];
const waiting: Array<(line: string) => void> = [];
let closed = false;
rl.on("line", (line) => (waiting.length ? waiting.shift()!(line) : pending.push(line)));
rl.on("close", () => {
  closed = true;
  for (const resolve of waiting.splice(0)) resolve("q");
});
const ask = (prompt: string): Promise<string> => {
  stdout.write(prompt);
  if (pending.length) return Promise.resolve(pending.shift()!);
  if (closed) return Promise.resolve("q");
  return new Promise((resolve) => waiting.push(resolve));
};
const show = (state: Pick<InterviewState, "brief" | "session">) => {
  console.log(`\n== Interview #${state.session.id}: ${state.session.topic}`);
  if (state.session.reason) console.log(`   (${state.session.reason})`);
  if (state.brief?.text) console.log(`\nWhat I already know:\n${state.brief.text}`);
};
const showTopics = (topics: InterviewTopicSuggestion[]) =>
  topics.forEach((topic, i) => console.log(`  ${i + 1}. [${topic.priority}] ${topic.title}${topic.reason ? `: ${topic.reason}` : ""}`));

/** Pauses the active interview and moves to suggestion number `pick`, or to `pick` as a free-text topic. */
function switchTo(topics: InterviewTopicSuggestion[], pick: string) {
  const chosen = topics[Number(pick) - 1];
  if (chosen?.sessionId) return switchCareerInterviewTopic({ resumeSessionId: chosen.sessionId });
  return switchCareerInterviewTopic(chosen ? { suggestionKey: chosen.key } : { topic: pick });
}

/** For a question no node holds yet (a draft blocker): where the answer belongs. */
async function askAttach(): Promise<{ kind: CareerNodeKind; name: string } | undefined> {
  const name = (await ask("  which project, role, employer or client was that in? ")).trim();
  if (!name) return undefined;
  const kind = (await ask("  is that a project, role, employer or client? [project] ")).trim() || "project";
  return { kind: kind as CareerNodeKind, name };
}

/** For a stack or domain question, asks for the parts a free-text answer can't be relied on for. URLs and numbers are picked up from the answer itself. */
async function askParts(question: InterviewQuestion): Promise<InterviewExtraction> {
  const extracted: InterviewExtraction = {};
  if (question.facet === "stack" || question.facet === "dates" || question.facet === null) {
    const skills = list(await ask("  skills, comma separated (name@version), blank for none: "));
    extracted.skills = skills.map((item) => {
      const [name, version] = item.split("@");
      return { name: name!.trim(), version: version?.trim() || undefined };
    });
  }
  if (question.facet === "domain") {
    extracted.domains = list(await ask("  industries the work was in, comma separated: ")).map((name) => ({ name }));
    for (const name of list(await ask("  industries it transfers to, comma separated: "))) {
      const rationale = (await ask(`  why does it transfer to ${name}? `)).trim();
      if (rationale) extracted.domains.push({ name, transferable: true, rationale });
    }
  }
  if (question.probe === "confirm" && question.facet === "summary") {
    const summary = (await ask("  corrected one-line summary (blank keeps it): ")).trim();
    if (summary) extracted.summary = summary;
  }
  return extracted;
}

try {
  let state: InterviewState;
  if (values.resume) state = switchCareerInterviewTopic({ resumeSessionId: Number(values.resume) });
  else if (values.node || values.topic) state = startCareerInterview({ nodeId: values.node ? Number(values.node) : undefined, topic: values.topic });
  else {
    const active = getActiveInterviewSession();
    state = active ? switchCareerInterviewTopic({ resumeSessionId: active.id }) : startCareerInterview({});
  }
  show(state);
  let question = state.question;
  let topics: InterviewTopicSuggestion[] = state.suggestions ?? [];
  let sessionId = state.session.id;

  while (true) {
    if (!question) {
      console.log("\nThat covers this topic's thin spots. Next topics:");
      topics = topics.length ? topics : suggestInterviewTopics({ limit: 5 });
      showTopics(topics);
      const pick = (await ask("Pick a number, type a topic, /done [note], or q: ")).trim();
      if (!pick || pick === "q") break;
      if (pick.startsWith("/done")) {
        completeCareerInterview({ sessionId, note: pick.slice(5).trim() || undefined });
        console.log(`Interview #${sessionId} completed.`);
        break;
      }
      state = switchTo(topics, pick);
      show(state);
      ({ question } = state);
      sessionId = state.session.id;
      topics = state.suggestions ?? [];
      continue;
    }

    console.log(`\n${question.nodeName ? `[${question.nodeName}${question.facet ? ` / ${question.facet}` : ""}] ` : ""}${question.text}`);
    const line = (await ask("> ")).trim();
    if (!line) continue;
    if (line === "q") break;
    if (line === "/pause") {
      pauseCareerInterview(sessionId);
      console.log(`Interview #${sessionId} paused.`);
      break;
    }
    if (line.startsWith("/done")) {
      const done = completeCareerInterview({ sessionId, note: line.slice(5).trim() || undefined });
      console.log(`Interview #${sessionId} completed: ${done.savedToGraph.length} graph change(s).`);
      break;
    }
    if (line === "/topics") {
      topics = suggestInterviewTopics({ limit: 8 });
      showTopics(topics);
      continue;
    }
    if (line.startsWith("/switch")) {
      const next = switchTo(topics, line.slice(7).trim());
      if (next.paused) console.log(`(Interview #${next.paused.id} paused.)`);
      show(next);
      ({ question } = next);
      sessionId = next.session.id;
      continue;
    }

    try {
      const result =
        line === "/undo"
          ? continueCareerInterview({ sessionId, retractLast: true })
          : line === "s"
            ? continueCareerInterview({ sessionId, skip: true })
            : await (async () => {
                const moveOn = line.startsWith("n ");
                const answer = moveOn ? line.slice(2).trim() : line;
                const attachTo = question!.nodeId === null ? await askAttach() : undefined;
                return continueCareerInterview({ sessionId, answer, moveOn, attachTo, extracted: await askParts(question!) });
              })();
      for (const undone of result.retracted ?? []) console.log(`  Undone: ${undone}`);
      for (const saved of result.savedToGraph) console.log(`  ${saved}`);
      if (result.detected.metricSentences.length) console.log(`  (Numbers noticed, not saved as outcomes: ${result.detected.metricSentences.join(" | ")})`);
      if (result.note) console.log(`  ${result.note}`);
      question = result.question;
      topics = result.suggestions ?? topics;
    } catch (error) {
      console.error(`  not saved: ${(error as Error).message}`);
    }
  }
} finally {
  rl.close();
}
