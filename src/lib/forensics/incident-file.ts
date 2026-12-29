import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { DbOption } from "../store/gigs.js";
import { importIncidents, incidents } from "../store/incident-log.js";

export function exchangeIncidents(mode: string, path: string, opts: DbOption = {}) {
  if (mode === "import") return importIncidents(readFileSync(path, "utf8"), opts);
  if (mode !== "export") throw new Error("Choose import or export");
  const rows = incidents(opts);
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, rows.map(row => JSON.stringify(row) + "\n").join(""), { mode: 0o600, flag: "wx" });
  try {
    renameSync(tmp, path);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
  return rows.length;
}
