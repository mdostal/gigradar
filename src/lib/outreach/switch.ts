// The owner's command `npm run outreach:approval` (PANT-3743, docs/outreach-approval.md).
import { parseArgs } from "node:util";
import { peekRawConfig, saveConfig } from "../config/save.js";
import { OutreachApprovalSchema } from "../config/schema.js";
import type { OutreachApprovalConfig } from "../types.js";
import { votumHealth } from "../votum/client.js";
import { chooseReply, heldReplies, type OutreachRow } from "./approval.js";
import { approvalOn, clearMarker, readMarker, setMarker } from "./marker.js";

const USAGE = "Say on, off, held, release <number> or drop <number>.";

function markerOrNull(): OutreachApprovalConfig | null {
  try { return readMarker(); } catch { return null; }
}

function save(setting: unknown): void {
  const saved = saveConfig({ outreachApproval: setting });
  if (!saved.ok) throw new Error(saved.error);
}

async function switchOn(given: Record<string, string | undefined>): Promise<string> {
  const before = markerOrNull();
  const parsed = OutreachApprovalSchema.safeParse({
    ...before, ...(peekRawConfig().outreachApproval as object | undefined),
    ...Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined)), enabled: true,
  });
  if (!parsed.success) throw new Error("Give --person, --socket and --opener-file. Both files need their full path.");
  const health = await votumHealth(parsed.data.socket);
  if (!health.ok) throw new Error(`Not switched on. ${health.why}`);
  // The mark first: if this stops halfway, nothing is sent.
  setMarker(parsed.data);
  try {
    save(parsed.data);
  } catch (e) {
    if (before) setMarker(before); else clearMarker();
    throw e;
  }
  return "Outreach approval is on.";
}

function switchOff(): string {
  const old = peekRawConfig().outreachApproval;
  // The mark last, for the same reason.
  if (old !== undefined) save({ ...(old as object), enabled: false });
  clearMarker();
  const held = heldReplies();
  return ["Outreach approval is off.", ...(held.length ? [describe(held)] : ["No replies are held."])].join("\n");
}

function describe(held: OutreachRow[]): string {
  const lines = held.map(({ id, state, opening: { message } }) => `  ${id}  ${state}  to ${message.to.join(", ")}  ${message.subject ?? ""}`.trimEnd());
  return [`${held.length} ${held.length === 1 ? "reply" : "replies"} put up for approval and not sent. While approval is off, they stay held until you release or drop them:`, ...lines,
    "  npm run outreach:approval -- release <number>   the reply policy decides about it again; in auto mode it is sent",
    "  npm run outreach:approval -- drop <number>      GigRadar never sends it"].join("\n");
}

export async function outreachApprovalCommand(args: string[]): Promise<string> {
  const { positionals: [action, number], values } = parseArgs({
    args, allowPositionals: true,
    options: { person: { type: "string" }, seat: { type: "string" }, socket: { type: "string" }, "opener-file": { type: "string" } },
  });
  switch (action) {
    case "on": return switchOn({ person: values.person, seat: values.seat, socket: values.socket, openerFile: values["opener-file"] });
    case "off": return switchOff();
    case "held": { const held = heldReplies(); return held.length ? describe(held) : "No replies are held."; }
    case "release": case "drop": {
      if (!/^\d+$/.test(number ?? "")) throw new Error(USAGE);
      return chooseReply(Number(number), action, approvalOn({ outreachApproval: OutreachApprovalSchema.optional().parse(peekRawConfig().outreachApproval) }));
    }
    default: throw new Error(USAGE);
  }
}
