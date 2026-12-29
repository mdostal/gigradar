// Remembers, outside the config, that outreach approval was switched on
// (PANT-3743). A build that doesn't know the setting drops it from the config
// at its next save. Without this mark, nobody would notice, and replies would
// go out without the owner.
import { peekRawConfig } from "../config/save.js";
import { OutreachApprovalSchema } from "../config/schema.js";
import { getDb, withTransaction } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import type { Config, OutreachApprovalConfig } from "../types.js";
import { approvalSettings } from "./approval.js";

/** The setting as it was switched on, or null when it never was or was switched off. Throws when it can't be read. */
export function readMarker({ db }: DbOption = {}): OutreachApprovalConfig | null {
  try {
    const row = (db ?? getDb()).prepare("SELECT setting FROM outreach_approval_marker").get();
    return row ? OutreachApprovalSchema.parse(JSON.parse(String(row.setting))) : null;
  } catch {
    throw new Error("Nothing is sent: GigRadar can't read whether outreach approval was switched on. To repair it, run "
      + "`npm run outreach:approval -- on --person … --socket … --opener-file …`, or `npm run outreach:approval -- off` to go without.");
  }
}

/** Replies let go while it was off need the owner's approval again. */
export function setMarker(setting: OutreachApprovalConfig, { db = getDb() }: DbOption = {}): void {
  withTransaction(db, () => {
    db.prepare("INSERT INTO outreach_approval_marker (id, setting) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET setting = excluded.setting")
      .run(JSON.stringify(setting));
    db.prepare("UPDATE outreach_messages SET owner_choice = NULL WHERE owner_choice = 'release'").run();
  });
}

export function clearMarker({ db = getDb() }: DbOption = {}): void {
  db.prepare("DELETE FROM outreach_approval_marker").run();
}

type ApprovalConfig = Pick<Config, "outreachApproval" | "schedulingPolicy">;

/** Whether the owner has to approve. Throws when the config and the mark disagree, and then nothing may be sent. */
export function approvalOn(config: ApprovalConfig, opts: DbOption = {}): boolean {
  const on = Boolean(approvalSettings(config));
  const wasOn = readMarker(opts) !== null || config.schedulingPolicy?.outreachApproval === true;
  if (wasOn && !on) {
    throw new Error("Nothing is sent: outreach approval was switched on, but the setting is missing or off in the config. An older GigRadar process may have "
      + "dropped it. Update every process, then run `npm run outreach:approval -- on`. To go without approval, run `npm run outreach:approval -- off`.");
  }
  return on;
}

/** The same question right before a send: still what it was at the start? */
export function approvalStill(on: boolean, config: ApprovalConfig, opts: DbOption = {}): boolean {
  try {
    return approvalOn(config, opts) === on;
  } catch {
    return false;
  }
}

/** From the config as it is on disk, for callers without a loaded one. Throws like `approvalOn`, and when the setting is not valid. */
export function currentApproval(opts: DbOption = {}, raw: Record<string, unknown> = peekRawConfig()): { on: boolean; setting?: OutreachApprovalConfig } {
  const setting = OutreachApprovalSchema.optional().safeParse(raw.outreachApproval);
  if (!setting.success) throw new Error("Nothing is sent: the outreachApproval setting in the config is not valid.");
  const policy = raw.schedulingPolicy as { outreachApproval?: unknown } | null | undefined;
  const schedulingPolicy = policy?.outreachApproval ? { outreachApproval: true as const } : undefined;
  return { on: approvalOn({ outreachApproval: setting.data, schedulingPolicy }, opts), setting: setting.data };
}
