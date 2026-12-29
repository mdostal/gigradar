import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/lib/config/load.js";
import { contactHistory } from "../src/lib/outreach/history-read.js";
import { getDb } from "../src/lib/store/db.js";
import { getGig } from "../src/lib/store/gigs.js";
import { cardea } from "../src/lib/funnel/cardea.js";
import { defaultRegistry, endpoint, toolNames } from "../src/lib/funnel/dealframe.js";
import { outreach, type Approve } from "../src/lib/funnel/workflow.js";

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error("Missing configuration");
  return value;
}

const confirm: Approve = async review => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  console.log(JSON.stringify(review, null, 2).replace(/[\u202a-\u202e\u2066-\u2069]/gi, ""));
  if (review.action === "skip") {
    console.log("All contacts skipped. Nothing will be sent to Cardea.");
    return false;
  }
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const code = randomBytes(3).toString("hex");
    const action = review.action === "enrich" ? "send to DealFrame for enrichment" : "save contacts and dispatch to Cardea";
    return await terminal.question(`Enter ${code} to ${action}, anything else cancels: `) === code;
  } finally {
    terminal.close();
  }
};

async function main() {
  const [command, id, domain, agent, name, icp] = process.argv.slice(2);
  if (command !== "sync" && (!(command === "gig" || command === "company") || !id || !domain || !agent)) {
    console.error("Expected sync | gig KEY DOMAIN AGENT | company ID DOMAIN AGENT NAME ICP");
    process.exitCode = 1;
    return;
  }
  const channel = cardea(new URL(required("CARDEA_DISPATCH_URL")), new URL(required("CARDEA_OUTCOMES_URL")),
    required("CARDEA_API_KEY"));
  const tools = toolNames.parse(JSON.parse(required("DEALFRAME_TOOLS")));
  const client = new Client({ name: "gigradar", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { Authorization: `Bearer ${required("DEALFRAME_API_KEY")}` }, redirect: "error" },
  });
  let connected = false;
  try {
    const registry = defaultRegistry({
      async callTool(...args) {
        if (!connected) {
          await client.connect(transport);
          connected = true;
        }
        return client.callTool(...args);
      },
    }, tools);
    const historyOf = command === "sync" ? undefined : contactHistory(loadConfig());
    const workflow = outreach(getDb(), registry, "dealframe", channel, historyOf);
    if (command === "sync") {
      console.log("Pipeline updates", await workflow.sync());
      return;
    }
    const gig = command === "gig" ? getGig(id!) : undefined;
    if (command === "gig" && !gig?.company) throw new Error("Gig or company missing");
    const batch = await workflow.run({
      opportunityId: id!, domain: domain!, name: gig?.company ?? name!, icp: gig?.title ?? icp!,
    }, agent!, confirm);
    console.log(batch ? `Dispatched batch ${batch}` : "Cancelled before dispatch");
  } finally {
    await client.close();
  }
}

main().catch(() => {
  // Provider errors can contain credentials or prospect data.
  console.error("Funnel failed. Check configuration, target and ledger before retrying.");
  process.exitCode = 1;
});
