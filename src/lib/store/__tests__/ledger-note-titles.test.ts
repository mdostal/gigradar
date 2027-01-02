// A ledger's bracketed note on a title (#807): an import stores the bare
// title and keeps the note apart, and repairLedgerNoteTitles() does the
// same for gigs stored before that. All data here is invented.
import { describe, expect, it } from "vitest";
import { runRepairTitles } from "../../apply/repair-titles-cli.js";
import { getGig, recordScan } from "../gigs.js";
import { importApplications, recordApplication, repairLedgerNoteTitles } from "../applications.js";
import { useTempDb } from "./apply-store-helpers.js";

const temp = useTempDb("ledger-note-titles");

const NOTED = "Head of Engineering (remote; pay unknown)";

function storeApplied(externalId: string, title: string, raw?: unknown) {
  const db = temp.db();
  recordScan([{ sourceId: "import", gigs: [{ sourceId: "import", externalId, title, company: "Harbor Freightworks", url: `https://careers.example.org/${externalId}`, raw }] }], { db });
  recordApplication({ gigKey: `import:${externalId}`, channel: "manual", resumeUsed: null, answersUsed: null, confirmation: null, submittedAt: "2026-12-20T10:00:00.000Z" }, { db });
  return `import:${externalId}`;
}

describe("importApplications with a ledger note in the title (#807)", () => {
  it("stores the bare title and keeps the note in raw", () => {
    const [row] = importApplications([{ url: "https://careers.example.org/openings/9", title: NOTED, company: "Harbor Freightworks", channel: "sync" }], { db: temp.db() });
    expect(getGig(row!.gigKey, { db: temp.db() })).toMatchObject({ title: "Head of Engineering", raw: { ledgerNote: "remote; pay unknown" } });
  });

  it("keeps a title with no ledger note as it is", () => {
    const [row] = importApplications([{ url: "https://careers.example.org/openings/10", title: "Staff Engineer (Backend)", company: "Harbor Freightworks", channel: "sync" }], { db: temp.db() });
    const gig = getGig(row!.gigKey, { db: temp.db() });
    expect(gig?.title).toBe("Staff Engineer (Backend)");
    expect(gig?.raw).toBeUndefined();
  });
});

describe("repairLedgerNoteTitles (#807)", () => {
  it("lists in a dry run and changes nothing", () => {
    const key = storeApplied("a1", NOTED);
    const result = repairLedgerNoteTitles({}, { db: temp.db() });
    expect(result).toEqual({ dryRun: true, repaired: [{ gigKey: key, from: NOTED, to: "Head of Engineering", note: "remote; pay unknown", noteKept: true }] });
    expect(getGig(key, { db: temp.db() })?.title).toBe(NOTED);
  });

  it("re-derives applied-to titles, merges the note into an object raw, and is idempotent", () => {
    const noted = storeApplied("a1", NOTED, { board: "example" });
    const other = storeApplied("a2", "Head of Engineering (Seattle or US remote, 80% hands-on, pay unknown)", ["not", "an", "object"]);
    const plain = storeApplied("a3", "Staff Engineer (Backend)");
    const result = repairLedgerNoteTitles({ dryRun: false }, { db: temp.db() });
    expect(result.repaired.map((r) => [r.gigKey, r.noteKept])).toEqual([[noted, true], [other, false]]);
    expect(getGig(noted, { db: temp.db() })).toMatchObject({ title: "Head of Engineering", raw: { board: "example", ledgerNote: "remote; pay unknown" } });
    expect(getGig(other, { db: temp.db() })).toMatchObject({ title: "Head of Engineering", raw: ["not", "an", "object"] });
    expect(getGig(plain, { db: temp.db() })?.title).toBe("Staff Engineer (Backend)");
    expect(repairLedgerNoteTitles({ dryRun: false }, { db: temp.db() }).repaired).toEqual([]);
  });

  it("says in the CLI output when a note cannot be kept", () => {
    storeApplied("a1", NOTED, ["not", "an", "object"]);
    const lines: string[] = [];
    runRepairTitles([], (l) => lines.push(l), { db: temp.db() });
    expect(lines[0]).toContain('note "remote; pay unknown" is not kept');
  });

  it("leaves a gig nobody applied to alone", () => {
    recordScan([{ sourceId: "import", gigs: [{ sourceId: "import", externalId: "n1", title: NOTED, company: "Harbor Freightworks", url: "https://careers.example.org/n1" }] }], { db: temp.db() });
    expect(repairLedgerNoteTitles({ dryRun: false }, { db: temp.db() }).repaired).toEqual([]);
  });

  it("runs from the CLI as a dry run unless --apply", () => {
    const key = storeApplied("a1", NOTED);
    const lines: string[] = [];
    expect(runRepairTitles([], (l) => lines.push(l), { db: temp.db() }).dryRun).toBe(true);
    expect(lines.at(-1)).toContain("1 titles carry a ledger note");
    expect(lines[0]).not.toContain("not kept");
    runRepairTitles(["--apply"], (l) => lines.push(l), { db: temp.db() });
    expect(getGig(key, { db: temp.db() })?.title).toBe("Head of Engineering");
    expect(() => runRepairTitles(["--force"], () => {}, { db: temp.db() })).toThrow("unknown argument");
  });
});
