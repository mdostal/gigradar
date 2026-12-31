// Search profiles (#660): a dashboard action runs for the profile its page
// was rendered for, not for whatever the one process-wide pick says by the
// time it runs (another tab switched, or the switch landed mid-action).
// All names and values are invented fixtures.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => sent.headers }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { recallAnswers, rememberAnswer } from "@/lib/apply/answer-memory";
import { closeDb } from "@/lib/store";
import { activeProfileId, DEFAULT_PROFILE_ID, enterProfile, runInProfile, setProcessProfile } from "@/lib/store/profile-context";
import { addProfile } from "@/lib/profiles/registry";
import { confirmAnswerAction } from "../answers/actions";
import { RENDERED_PROFILE_HEADER, renderedProfile } from "../profile-binding";

const FRIEND = "kim-fixture";
let tmpData: string;

beforeEach(() => {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-profile-binding-test-"));
  vi.stubEnv("XDG_DATA_HOME", tmpData);
  sent.headers = new Headers();
  setProcessProfile(DEFAULT_PROFILE_ID);
});

afterEach(() => {
  closeDb();
  setProcessProfile(DEFAULT_PROFILE_ID);
  vi.unstubAllEnvs();
  fs.rmSync(tmpData, { recursive: true, force: true });
});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [k, v] of Object.entries(fields)) data.set(k, v);
  return data;
}

describe("rendered profile", () => {
  it("follows the header the tab sent, else the pick", async () => {
    await expect(renderedProfile()).resolves.toBe(DEFAULT_PROFILE_ID);
    setProcessProfile(FRIEND);
    await expect(renderedProfile()).resolves.toBe(FRIEND);
    sent.headers = new Headers({ [RENDERED_PROFILE_HEADER]: DEFAULT_PROFILE_ID });
    await expect(renderedProfile()).resolves.toBe(DEFAULT_PROFILE_ID);
  });

  it("refuses a header that is not a profile id, or a profile that was removed", async () => {
    sent.headers = new Headers({ [RENDERED_PROFILE_HEADER]: "../owner" });
    await expect(renderedProfile()).rejects.toThrow(/not valid/);
    sent.headers = new Headers({ [RENDERED_PROFILE_HEADER]: "gone-fixture" });
    await expect(renderedProfile()).rejects.toThrow(/no longer exists/);
    expect(fs.existsSync(path.join(tmpData, "gigradar", "profiles", "gone-fixture"))).toBe(false);
  });

  it("runs an action from a stale tab for the profile that tab shows", async () => {
    vi.stubEnv("PATH", path.join(tmpData, "no-host-binaries"));
    addProfile({
      id: FRIEND,
      label: "Kim Fixture",
      person: { name: "Kim Fixture", roles: ["Data engineer"], skills: ["Python"], timezone: "UTC" },
      groups: [
        {
          id: "g1",
          label: "Contract",
          needs: {
            engagementProfiles: [{ id: "contract", label: "Contract", types: ["contract"], minRate: 60, highRate: 120, maxHours: 40, maxHoursAtHighRate: 40, rateUnit: "hour" }],
            freshStageOnly: false,
            remoteOnly: false,
          },
        },
      ],
      consent: { mayShare: ["name"], note: "fixture" },
      authOf: () => "none",
    });
    runInProfile(FRIEND, () => rememberAnswer({ topic: "notice-period", question: "Notice period?", answer: "Two weeks", savedBy: "agent" }));
    rememberAnswer({ topic: "notice-period", question: "Notice period?", answer: "Two weeks", savedBy: "agent" });
    // Another tab picked the owner since this tab rendered the friend's page.
    sent.headers = new Headers({ [RENDERED_PROFILE_HEADER]: FRIEND });

    await confirmAnswerAction(form({ topic: "notice-period", seen: "Two weeks" }));

    expect(runInProfile(FRIEND, () => recallAnswers()[0])).toMatchObject({ savedBy: "owner" });
    expect(recallAnswers()[0]).toMatchObject({ savedBy: "agent" });
    expect(activeProfileId()).toBe(DEFAULT_PROFILE_ID);
  });

  it("stays on its profile when the pick changes while it awaits", async () => {
    async function action() {
      enterProfile(await renderedProfile());
      const before = activeProfileId();
      setProcessProfile(FRIEND);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [before, activeProfileId()];
    }
    await expect(action()).resolves.toEqual([DEFAULT_PROFILE_ID, DEFAULT_PROFILE_ID]);
    // The caller is not pinned: it sees the new pick.
    expect(activeProfileId()).toBe(FRIEND);
  });
});

// Pages, unlike the root layout, render again on every navigation, so each
// one tells the tab which profile it shows.
describe("every page records the profile it was rendered for", () => {
  it("renders a RenderedProfileMarker", () => {
    const appDir = path.resolve(__dirname, "..");
    const pages = (function walk(dir: string): string[] {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? (e.name === "__tests__" ? [] : walk(path.join(dir, e.name))) : e.name === "page.tsx" ? [path.join(dir, e.name)] : [],
      );
    })(appDir);
    expect(pages.length).toBeGreaterThan(20);
    expect(pages.filter((f) => !fs.readFileSync(f, "utf8").includes("<RenderedProfileMarker />")).map((f) => path.relative(appDir, f))).toEqual([]);
  });
});

// Every server action starts with the binding; a new one that forgets it
// would act on whichever profile is picked when it runs.
describe("every dashboard server action is bound", () => {
  const LINE = "enterProfile(await renderedProfile());";
  // Switching profiles is about the pick itself, so it is the one exception.
  const EXEMPT = new Set(["search-profile-actions.ts"]);
  const appDir = path.resolve(__dirname, "..");

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === "__tests__" ? [] : sourceFiles(full);
      return /\.tsx?$/.test(e.name) ? [full] : [];
    });
  }

  function unbound(file: string): string[] {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes('"use server"')) return [];
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const wholeFile = sf.statements[0] && ts.isExpressionStatement(sf.statements[0]) && sf.statements[0].getText().startsWith('"use server"');
    const missing: string[] = [];
    const has = (mods: ts.NodeArray<ts.ModifierLike> | undefined, kind: ts.SyntaxKind) => !!mods?.some((m) => m.kind === kind);
    // The binding comes first, after an inline "use server" directive.
    const firstIs = (body: ts.Block, text: string) => {
      const [a, b] = body.statements;
      return a?.getText() === text || (a?.getText() === '"use server";' && b?.getText() === text);
    };
    const check = (name: string, body: ts.ConciseBody | undefined) => {
      if (!body || !ts.isBlock(body) || !firstIs(body, LINE)) missing.push(`${path.relative(appDir, file)}: ${name}`);
    };
    const visit = (n: ts.Node) => {
      if (wholeFile) {
        if (ts.isFunctionDeclaration(n) && has(n.modifiers, ts.SyntaxKind.ExportKeyword)) check(n.name?.text ?? "default", n.body);
        if (ts.isVariableStatement(n) && has(n.modifiers, ts.SyntaxKind.ExportKeyword))
          for (const d of n.declarationList.declarations)
            if (d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) check(d.name.getText(), d.initializer.body);
        return;
      }
      if ((ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.body && ts.isBlock(n.body) && firstIs(n.body, '"use server";'))
        check(ts.isFunctionDeclaration(n) ? n.name?.text ?? "anonymous" : "inline", n.body);
      ts.forEachChild(n, visit);
    };
    if (wholeFile) sf.statements.forEach(visit);
    else visit(sf);
    return missing;
  }

  it("binds each one to the profile its page was rendered for", () => {
    const files = sourceFiles(appDir).filter((f) => !EXEMPT.has(path.basename(f)));
    expect(files.filter((f) => fs.readFileSync(f, "utf8").includes('"use server"')).length).toBeGreaterThan(20);
    expect(files.flatMap(unbound)).toEqual([]);
  });

  // API routes the dashboard calls bind the same way; the rest say why not.
  const ROUTES_NOT_BOUND: Record<string, string> = {
    "api/health/route.ts": "reports on the process, not a profile",
    "api/import-status/route.ts": "reads one install-wide stamp file",
    "api/plugin-status/gigradar/route.ts": "reports on the install, not a profile",
    "api/oauth/[provider]/callback/route.ts": "runs for the profile stored with the sign-in it completes",
  };
  it("binds each dashboard API route, and pins Pantheon's and Cardea's to the owner", () => {
    const routes = sourceFiles(path.join(appDir, "api")).filter((f) => path.basename(f) === "route.ts");
    const wrong = routes.flatMap((file) => {
      const rel = path.relative(appDir, file);
      const text = fs.readFileSync(file, "utf8");
      if (rel in ROUTES_NOT_BOUND) return [];
      if (rel.startsWith("api/cardea/")) return /return handleCardea(Event|Context)\(request\);/.test(text) ? [] : [rel];
      if (rel.startsWith("api/pantheon/")) return text.includes("handlePantheonRequest(") ? [] : [rel];
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const handlers = sf.statements.filter(
        (n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && /^(GET|POST|PUT|PATCH|DELETE)$/.test(n.name?.text ?? ""),
      );
      const unboundHandlers = handlers.filter((h) => h.body?.statements[0]?.getText() !== LINE);
      return handlers.length > 0 && unboundHandlers.length === 0 ? [] : [rel];
    });
    expect(routes.length).toBeGreaterThan(8);
    expect(wrong).toEqual([]);
  });
});
