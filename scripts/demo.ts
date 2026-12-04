// Demo mode (PANT-1851): a throwaway gigradar install filled with invented
// sample data, for screen recordings and for trying the tool without
// touching a real profile. See docs/demo.md.
//
//   npm run demo:seed   (re)build the demo data dir from demo/*.json
//   npm run demo        the dashboard against the demo data dir
//   npm run demo:mcp    the MCP server against the demo data dir
//
// Everything lives under one directory (default ./.demo-data, override
// with GIGRADAR_DEMO_DIR). XDG_DATA_HOME and XDG_CONFIG_HOME both point
// there, so the real ~/.local/share/gigradar and its key are never read
// or written. The seed uses the real pipeline (saveConfig(), runRadar(),
// saveDraft(), evaluateAutoFire()), so the gate reasons, tiers and audit
// rows on screen are what the product computes, not hand-written output.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEMO_DIR = path.resolve(process.env.GIGRADAR_DEMO_DIR ?? path.join(REPO_ROOT, ".demo-data"));
const MARKER = path.join(DEMO_DIR, ".gigradar-demo");
export const DEMO_SOURCE_ID = "demo-board";

/** Env for any process that should see only the demo install. */
function demoEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XDG_DATA_HOME: path.join(DEMO_DIR, "data"),
    XDG_CONFIG_HOME: path.join(DEMO_DIR, "config"),
  };
  // A DB path override would point the demo at some other store.
  delete env.GIGRADAR_DB_PATH;
  return env;
}

function readJson<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "demo", name), "utf8")) as T;
}

/** Deletes a previous demo dir, and refuses to delete anything else. */
function resetDemoDir(): void {
  if (fs.existsSync(DEMO_DIR)) {
    const empty = fs.readdirSync(DEMO_DIR).length === 0;
    if (!empty && !fs.existsSync(MARKER)) {
      throw new Error(`${DEMO_DIR} exists and was not created by demo:seed. Remove it yourself or set GIGRADAR_DEMO_DIR.`);
    }
    fs.rmSync(DEMO_DIR, { recursive: true, force: true });
  }
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  fs.writeFileSync(MARKER, "created by `npm run demo:seed`; safe to delete\n");
}

interface DemoGig {
  externalId: string;
  postedDaysAgo: number;
  [field: string]: unknown;
}

async function seed(): Promise<void> {
  resetDemoDir();
  Object.assign(process.env, demoEnv());
  delete process.env.GIGRADAR_DB_PATH;

  // Imported only now: the store and config modules read the XDG paths.
  const { saveConfig } = await import("../src/lib/config/save.js");
  const { registerSource } = await import("../src/lib/sources/source.js");
  const { runRadar } = await import("../src/lib/apply/runner.js");
  const { evaluateAutoFire } = await import("../src/lib/apply/autofire.js");
  const store = await import("../src/lib/store/index.js");

  const saved = saveConfig(readJson<Record<string, unknown>>("demo-config.json"));
  if (!saved.ok) throw new Error(`demo config rejected: ${saved.error}`);
  const config = saved.data;

  const now = Date.now();
  const gigs = readJson<DemoGig[]>("demo-gigs.json").map(({ postedDaysAgo, ...gig }) => ({
    ...gig,
    sourceId: DEMO_SOURCE_ID,
    postedAt: new Date(now - postedDaysAgo * 86_400_000).toISOString(),
  }));

  // The sample board exists only inside this script. The saved config keeps
  // it disabled, so a sweep from the demo dashboard fetches nothing.
  registerSource({ id: DEMO_SOURCE_ID, label: "Demo board (sample data)", auth: "none", fetch: async () => gigs as never });
  const scan = await runRadar({ ...config, sources: [{ id: DEMO_SOURCE_ID, enabled: true }] });
  if (scan.errors.length > 0) throw new Error(`demo scan failed: ${JSON.stringify(scan.errors)}`);
  store.recordScanCycle({ sourcesTotal: 1, incompleteSourceIds: [] });

  const key = (n: string) => store.gigKey(DEMO_SOURCE_ID, `demo-${n}`);

  store.saveDraft(key("001"), {
    format: "cover-letter",
    coverText:
      "Hi Quillfern team,\n\nYou need someone to own the architecture, make the first platform hire and set a delivery rhythm for a six-person team. That is the work I do as a fractional CTO: I have set up TypeScript service platforms for small product teams and hired their first platform engineers.\n\nFifteen hours a week works for me, and I can start with an architecture review in the first week.\n\nRiley Sample (sample applicant, not a real person)",
    answers: {
      "Why this role?": "The team is small enough that architecture and hiring decisions land the same week they are made.",
      "Hourly rate": "140",
    },
  });
  store.setDraftStatus(key("001"), "approved");

  store.saveDraft(key("002"), {
    format: "cover-letter",
    coverText:
      "Hi Tessera Harbor team,\n\nMoving payment flows off a monolith is mostly a sequencing problem: which flow moves first, and how you prove parity before cutting over. I have led that kind of migration onto TypeScript services and can do it in the three months you describe.\n\nRiley Sample (sample applicant, not a real person)",
    answers: { "Hourly rate": "140" },
  });

  store.saveApplicantAnswer({ topic: "work-authorization", question: "Are you authorized to work in the United States?", answer: "Yes", category: "eligibility", source: "demo seed" });
  store.saveApplicantAnswer({ topic: "notice-period", question: "When can you start?", answer: "Within two weeks", category: "availability", source: "demo seed" });

  // Apply queue (/apply): the two drafted gigs wait in the queue, and one
  // form question waits for the owner in the needs-answer inbox.
  const { platformForUrl } = await import("../src/lib/apply/queue.js");
  for (const n of ["001", "002"]) {
    const gig = store.getGig(key(n))!;
    store.enqueueApplication({ gigKey: gig.key, platform: platformForUrl(gig.url), url: gig.url, company: gig.company ?? null, role: gig.title, payTop: gig.rate?.max ?? gig.rate?.min ?? null, hasDraft: true });
  }
  store.raiseNeedsAnswer({ question: "Do you hold an active security clearance?", kind: "select", options: ["Yes", "No"], gigKey: key("002"), platform: platformForUrl("https://jobs.example.test/demo-002") });

  // Audit log: ask the submit policy about four gigs, the same call an
  // agent makes through the MCP `check_submit` tool. Each call writes one
  // autofire_decisions row. Dry run is on, so nothing is ever "fired".
  const decisions = ["001", "002", "003", "009"].map((n) => evaluateAutoFire(key(n), config, { channel: "agent" }));

  const all = store.listGigs({});
  const passed = all.filter((g) => (g.matchedGroupIds ?? []).length > 0);
  store.closeDb();

  console.log(`demo data dir: ${DEMO_DIR}`);
  console.log(`gigs: ${all.length} (${passed.length} pass the gate, ${all.length - passed.length} rejected with reasons)`);
  for (const g of all) {
    console.log(`  ${(g.matchedGroupIds ?? []).length > 0 ? "pass" : "FAIL"}  ${g.tier ?? "-"}\t${g.title} | ${g.company}`);
  }
  console.log("submit policy decisions (audit log):");
  for (const d of decisions) console.log(`  ${d.gigKey}: fired=${d.fired}${d.dryRun ? " (dry run)" : ""} | ${d.reasons.join("; ")}`);
  console.log("next: `npm run demo` (dashboard) or `npm run demo:mcp` (MCP server)");
}

/** Runs an npm script with the demo env and mirrors its exit code. */
function runNpmScript(script: string, args: string[]): void {
  if (!fs.existsSync(MARKER)) {
    console.error("No demo data yet. Run `npm run demo:seed` first.");
    process.exit(1);
  }
  const child = spawn("npm", ["run", "--silent", script, ...(args.length > 0 ? ["--", ...args] : [])], {
    cwd: REPO_ROOT,
    env: demoEnv(),
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

const [command, ...rest] = process.argv.slice(2);
if (command === "seed") {
  seed().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
} else if (command === "dev" || command === "mcp") {
  runNpmScript(command, rest);
} else {
  console.error("usage: tsx scripts/demo.ts <seed|dev|mcp>");
  process.exit(1);
}
