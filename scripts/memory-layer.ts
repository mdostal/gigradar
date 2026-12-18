import { readFileSync } from "node:fs";
import { layerMemory, noteKinds } from "../src/lib/memory/layers.js";

const [action, kind, flag] = process.argv.slice(2);
const memory = layerMemory();
const text = readFileSync(0, "utf8").trim();
if (!text) throw new Error("Supply a query or note on stdin");
const note = noteKinds.find(name => name === kind);
if (action === "remember" && note) {
  console.log(await memory.remember(note, text, flag === "--verified"));
} else if (action === "recall" && (note || kind === "career")) {
  console.log(JSON.stringify(await memory.recall(note ?? "career", text), null, 2));
} else if (action === "schedule" && kind === "calendar-rules") {
  console.log(JSON.stringify(await memory.schedulingRules(text), null, 2));
} else {
  throw new Error("Expected remember/recall <note kind>, recall career or schedule calendar-rules");
}
