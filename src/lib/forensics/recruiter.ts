import { createHash } from "node:crypto";
import { ScamScreenSchema } from "../config/scam-screen.js";
import { peekRawConfig } from "../config/save.js";
import { getDb } from "../store/db.js";
import type { DbOption } from "../store/gigs.js";
import { knownScam } from "./screen.js";

export function recruiterScreen(opts: DbOption, settings = peekRawConfig().scamScreen) {
  const db = opts.db ?? getDb();
  const c = ScamScreenSchema.parse(settings ?? {});
  const seen = db.prepare("SELECT 1 FROM scam_templates WHERE fingerprint=?");
  const remember = db.prepare("INSERT OR IGNORE INTO scam_templates VALUES (?)");
  return (sender: string, body: string, company?: string, gigKey?: string, displayName?: string) => {
    const name = displayName ?? (sender.includes("<") ? sender.split("<")[0] : "");
    const display = name?.replace(/"/g,"").trim().toLowerCase();
    const signature = new RegExp(c.signature,"i").exec(body)?.[1]?.trim().toLowerCase();
    const text = body.replace(/\s+/g," ").trim();
    const normalized = text.toLowerCase().replace(/https?:\/\/\S+|\S+@\S+|\d+/g, "#");
    const fingerprint = normalized.length >= c.templateLength
      ? createHash("sha256").update(normalized).digest("hex") : null;
    const matches = (pattern: string) => new RegExp(pattern,"i").test(text);
    const risks = {
      webmail: new RegExp(c.free,"i").test(sender),
      mismatch: display && signature && display !== signature && !display.startsWith(signature + " "),
      unnamed: !company && !matches(c.client),
      premature: matches(c.ask) && !matches(c.scope) && !matches(c.pay),
      sensitive: matches(c.danger),
      repeat: fingerprint && seen.get(fingerprint),
    };
    const score = (Object.keys(risks) as (keyof typeof risks)[]).reduce((n,k) => n + (risks[k] ? c[k] : 0),0);
    if (knownScam(opts,company,sender,gigKey) || score >= c.suspectAt) {
      if (fingerprint) remember.run(fingerprint);
      return "likely-scam";
    }
    return score >= c.agencyAt ? "unverified-agency" : "real";
  };
}

export function recentMailLabels(limit: number, unmatchedOnly: boolean, opts: DbOption = {}) {
  return (opts.db ?? getDb()).prepare(
    "SELECT message_id AS messageId, recruiter_label AS label FROM inbox_followups " +
    "WHERE recruiter_label IS NOT NULL AND (?=0 OR gig_key IS NULL) ORDER BY received_at DESC LIMIT ?"
  ).all(Number(unmatchedOnly),limit);
}
