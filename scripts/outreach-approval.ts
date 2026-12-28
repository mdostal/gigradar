// Switches outreach approval through Votum on or off (docs/outreach-approval.md). For the owner.
//   npm run outreach:approval -- on --person alice@example.com --socket /…/votum.sock --opener-file /…/opener.token
//   npm run outreach:approval -- off
import { parseArgs } from "node:util";
import { peekRawConfig, saveConfig } from "../src/lib/config/save.js";
import { OutreachApprovalSchema } from "../src/lib/config/schema.js";
import { votumHealth } from "../src/lib/votum/client.js";

async function main() {
  const { positionals: [action], values } = parseArgs({
    allowPositionals: true,
    options: { person: { type: "string" }, seat: { type: "string" }, socket: { type: "string" }, "opener-file": { type: "string" } },
  });
  if (action !== "on" && action !== "off") throw new Error("Say on or off.");
  const old = peekRawConfig().outreachApproval;
  if (action === "off" && old === undefined) return "Outreach approval is off already.";
  const given = { person: values.person, seat: values.seat, socket: values.socket, openerFile: values["opener-file"] };
  const parsed = OutreachApprovalSchema.safeParse({
    ...(old as object | undefined), ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)), enabled: action === "on",
  });
  if (!parsed.success) throw new Error("Give --person, --socket and --opener-file. Both files need their full path.");
  const setting = parsed.data;
  if (setting.enabled) {
    const health = await votumHealth(setting.socket);
    if (!health.ok) throw new Error(`Not switched on. ${health.why}`);
  }
  const saved = saveConfig({ outreachApproval: setting });
  if (!saved.ok) throw new Error(saved.error);
  return `Outreach approval is ${action}.`;
}

main().then(console.log, (e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
