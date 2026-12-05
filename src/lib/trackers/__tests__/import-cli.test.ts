// The command-line way into importTrackerRows() (#302). File reads and
// output go through a fake io; invented data.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listApplicationLedger } from "../../store/index.js";
import { parseTrackerImportArgs, runTrackerImport } from "../import-cli.js";
import { useTrackerDb } from "./tracker-test-helpers.js";

useTrackerDb();

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function fakeIo(files: Record<string, string>) {
  const lines: string[] = [];
  return {
    lines,
    io: {
      readFile: (name: string) => {
        const content = files[name];
        if (content === undefined) throw new Error(`no such file: ${name}`);
        return content;
      },
      print: (line: string) => void lines.push(line),
    },
  };
}

describe("parseTrackerImportArgs", () => {
  it("reads the three modes", () => {
    expect(parseTrackerImportArgs(["--list"])).toEqual({ mode: "list" });
    expect(parseTrackerImportArgs(["--tracker", "wellfound", "--print-extractor"])).toEqual({ mode: "print-extractor", tracker: "wellfound" });
    expect(parseTrackerImportArgs(["--tracker", "wellfound", "--rows", "-", "--taken-at", "2026-11-01T10:00:00Z"])).toEqual({ mode: "import", tracker: "wellfound", rows: "-", takenAt: "2026-11-01T10:00:00Z" });
    expect(parseTrackerImportArgs(["--tracker", "gofractional", "--html", "work.html"])).toEqual({ mode: "import", tracker: "gofractional", html: "work.html" });
  });

  it("refuses a missing tracker, both or neither input, a flag with no value and an unknown flag", () => {
    expect(() => parseTrackerImportArgs(["--rows", "r.json"])).toThrow(/--tracker is required/);
    expect(() => parseTrackerImportArgs(["--tracker", "wellfound"])).toThrow(/one of --rows or --html/);
    expect(() => parseTrackerImportArgs(["--tracker", "wellfound", "--rows", "r.json", "--html", "p.html"])).toThrow(/one of --rows or --html/);
    expect(() => parseTrackerImportArgs(["--tracker", "wellfound", "--rows", "--html"])).toThrow(/--rows needs a value/);
    expect(() => parseTrackerImportArgs(["--tracker", "wellfound", "--submit"])).toThrow(/unknown argument/);
  });
});

describe("runTrackerImport", () => {
  it("imports a saved page and prints what changed", () => {
    const { io, lines } = fakeIo({ "work.html": fs.readFileSync(path.join(FIXTURES, "gofractional-work.html"), "utf8") });
    const result = runTrackerImport({ mode: "import", tracker: "gofractional", html: "work.html" }, io);
    expect(result).toMatchObject({ found: [expect.anything(), expect.anything()] });
    expect(lines[0]).toBe("gofractional: 2 rows. Moved 0, found 2, current 0, unmatched 0, labels not understood 0.");
    expect(listApplicationLedger().map((a) => a.stage).sort()).toEqual(["applied", "rejected"]);
  });

  it("imports rows from a JSON file, and says so when the file is not JSON", () => {
    const rows = [{ company: "Acme Robotics", title: "Founding CTO", stageLabel: "Pending", applicationUrl: "https://wellfound.com/jobs/applications/700100200-4100200" }];
    const { io } = fakeIo({ "rows.json": JSON.stringify(rows), "bad.json": "<html>" });
    expect(runTrackerImport({ mode: "import", tracker: "wellfound", rows: "rows.json" }, io)).toMatchObject({
      found: [{ gigKey: "wellfound:4100200" }],
    });
    expect(() => runTrackerImport({ mode: "import", tracker: "wellfound", rows: "bad.json" }, io)).toThrow(/--rows is not readable JSON/);
  });

  it("imports messaging HTML through --threads", () => {
    const html = fs.readFileSync(path.join(FIXTURES, "wellfound-messages.html"), "utf8");
    const { io, lines } = fakeIo({ "messages.html": html });
    const args = parseTrackerImportArgs(["--tracker", "wellfound", "--threads", "--html", "messages.html"]);
    expect(runTrackerImport(args, io)).toEqual({ trackerId: "wellfound", threadsSynced: 1 });
    expect(lines).toEqual(["wellfound: 1 message threads synced."]);
    expect(listApplicationLedger()).toEqual([]);
  });

  it("prints a tracker's page-side extractor, and lists the trackers with their pages", () => {
    const extractor = fakeIo({});
    expect(runTrackerImport({ mode: "print-extractor", tracker: "wellfound" }, extractor.io)).toBeUndefined();
    expect(extractor.lines).toHaveLength(1);
    expect(extractor.lines[0]).toMatch(/^\(.*\)\(document\)$/s);
    expect(() => runTrackerImport({ mode: "print-extractor", tracker: "nope" }, extractor.io)).toThrow(/no status tracker "nope"/);

    const list = fakeIo({});
    runTrackerImport({ mode: "list" }, list.io);
    expect(list.lines).toContain("wellfound\tWellfound\thttps://wellfound.com/jobs/applications https://wellfound.com/jobs/applications/archived");
  });
});
