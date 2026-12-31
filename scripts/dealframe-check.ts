// `npm run dealframe:check`: read-only. Lists the tools DealFrame offers this
// key and says which of GigRadar's operations fit. Costs no credits.
import { loadConfig } from "../src/lib/config/load.js";
import { checkTools } from "../src/lib/funnel/dealframe.js";
import { dealframeReference, withDealFrame } from "../src/lib/two-today/provider.js";

async function main() {
  try { loadConfig(); } catch { /* only to read .env; the key can also come from the environment */ }
  const reference = dealframeReference({ dealframe: { apiKey: null, dailyActionLimit: 0 } }) ?? "env:DEALFRAME_API_KEY";
  const result = await withDealFrame(reference, checkTools);
  if (!result) {
    console.error(`No DealFrame key. Set ${reference.slice(4)} in the environment or in .env.`);
    process.exitCode = 2;
    return;
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`DealFrame offers ${result.total} tools. Balance: ${result.balance ?? "not given"}.`);
    for (const { operation, fits, tools } of result.operations) {
      console.log(`${fits ? "fits   " : "NO FIT "} ${operation}`);
      for (const tool of tools) {
        const cost = tool.metered ? ` (costs credits: ${tool.price ?? "price not published"})` : "";
        console.log(`          ${tool.tool}${cost}${tool.problem ? `: ${tool.problem}` : ""}`);
      }
    }
    console.log(`All tools: ${result.names.map((name) => name.replace(/[^\w.-]/g, "?")).join(", ")}`);
  }
  if (result.operations.some((item) => !item.fits)) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error && /^DealFrame /.test(error.message) ? error.message : "The check failed.");
  process.exitCode = 1;
});
