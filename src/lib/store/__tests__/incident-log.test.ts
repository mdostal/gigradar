import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { exchangeIncidents } from "../../forensics/incident-file.js";
import { knownScam } from "../../forensics/screen.js";
import { getPersonView } from "../../people/index.js";
import { recordApplicationStage } from "../application-stage-record.js";
import { recordApplication } from "../applications.js";
import { openIsolatedDb } from "../db.js";
import { ensureGig } from "../gigs.js";
import { incidents, incidentCounts, importIncidents } from "../incident-log.js";
import { recordInteraction, upsertPerson } from "../people.js";
import { at, useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("incident-log");

it("round trips a private snapshot, updates by id and rolls back invalid batches", () => {
  const db = temp.db();
  const dir = mkdtempSync(join(tmpdir(), "incidents-"));
  const file = join(dir, "log.jsonl");
  const other = openIsolatedDb();
  try {
    const row = { id: "one", occurredAt: at(0), type: "phishing", channel: "mail",
      claimedOrg: "Example Labs", claimedPerson: "A", lure: "offer", asks: ["fee"],
      actions: ["reported"], redFlags: ["payment"], exposed: ["phone", "Phone", "résumé"], verdict: "pending" };
    writeFileSync(file, JSON.stringify(row));
    expect(exchangeIncidents("import", file, { db })).toBe(1);
    expect(knownScam({ db }, row.claimedOrg)).toBe(false);
    const confirmed = { ...row, verdict: "scam" };
    importIncidents(JSON.stringify(confirmed), { db });
    expect(knownScam({ db }, row.claimedOrg)).toBe(true);
    expect(() => importIncidents(JSON.stringify(row)+"\n{", { db })).toThrow("line 2");
    expect(exchangeIncidents("export", file, { db })).toBe(1);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file,"utf8"))).toEqual(confirmed);
    exchangeIncidents("import", file, { db: other });
    expect(incidents({ db: other })).toEqual([confirmed]);
    importIncidents(JSON.stringify({ ...row, id: "two", occurredAt: at(-1-540) }), { db });
    const counts = incidentCounts(incidents({ db }));
    expect(counts.type.get("phishing")).toBe(2);
    expect(counts.channel.get("mail")).toBe(2);
    expect([...counts.week]).toEqual([["2026-03-02",1],["2026-02-23",1]]);
    expect([...counts.exposure]).toEqual([["phone",1],["resume",1]]);
  } finally {
    other.close();
    rmSync(dir, { recursive: true });
  }
});

it("projects person and company facts and links a withdrawn gig without counting retries", () => {
  const db = temp.db();
  const company = "Example Labs";
  const { key } = ensureGig({ company, title: "Role", sourceId: "test", externalId: "1", url: "https://example.test/1" }, { db });
  const person = upsertPerson({ name: "A", company: { name: company } }, { db });
  recordApplication({ gigKey:key, channel:"manual", resumeUsed:null, answersUsed:null, confirmation:null, submittedAt:at(0) }, { db });
  for (const when of [at(1),at(2)]) {
    recordApplicationStage(key, "withdrawn", when, undefined, { db, scam: { reason:"fee", exposed:["phone"] } });
  }
  expect(incidents({ db })).toMatchObject([{ gigKey:key, exposed:["phone"], actions:["withdrawn"] }]);
  expect(knownScam({ db }, company)).toBe(true);
  expect(getPersonView(person.id, { db })?.scamIncidents).toHaveLength(1);
  for (const link of [{ personId: person.id }, { companyId: person.company!.id }]) {
    recordInteraction({ ...link, kind:"fact", summary:"scam", source:"owner" }, { db });
  }
  expect(incidents({ db })).toHaveLength(3);
  expect(incidents({ db })).toContainEqual(expect.objectContaining({ personId: person.id }));
});
