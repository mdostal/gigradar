import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { generateText, Output } from "ai";
import { resolveLlmCredential } from "../config/env-store.js";
import { createAiSdkModel } from "../config/llm-client.js";
import { loadConfig } from "../config/load.js";
import { trackerRecipeDirectory } from "./local-recipes.js";
import { trackerIdPattern } from "./id.js";
import { captureAppliedPage, pageShape, readRecipeRows, trackerDesign, trackerRecipe, type TrackerRecipe } from "./recipe.js";
import { BUILTIN_TRACKERS } from "./register-all.js";
import { assertSyntheticFixture, makeTrackerFixture } from "./scaffold-fixture.js";

const upstream = "mdostal/gigradar";
const upstreamUrl = `https://github.com/${upstream}.git`;
const communityFile = "src/lib/trackers/community.json";
const testDirectory = "src/lib/trackers/__tests__";
const usage = "Usage: npm run tracker:scaffold -- <source-id> [--url <applied-page>] [--pr [--fork <owner/repo>]]";
const unambiguousStages: Readonly<Record<string, string>> = {
  applied: "applied", pending: "applied", submitted: "applied", received: "applied",
  viewed: "viewed", assessment: "assessment", screen: "screen", interview: "interview",
  interviewing: "interview", offer: "offer", rejected: "rejected", "not selected": "rejected",
  withdrawn: "withdrawn", expired: "expired",
};

// loadConfig populates process.env from the user's credential store. Keep
// those values in this process so candidate tests and hooks run independently.
const subprocessEnv = { ...process.env };
delete subprocessEnv.ANTHROPIC_API_KEY;
delete subprocessEnv.OPENAI_API_KEY;
delete subprocessEnv.GOOGLE_API_KEY;

function command(program: string, args: string[], cwd: string, inherit = false): string {
  return execFileSync(program, args, {
    cwd, encoding: "utf8", stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"], timeout: 10 * 60_000,
    env: { ...subprocessEnv, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  }) ?? "";
}

function verifiedFork(root: string, requested?: string): string {
  const login = command("gh", ["api", "user", "--jq", ".login"], root).trim();
  const fork = requested ?? `${login}/gigradar`;
  if (!/^[\w-]+\/[\w.-]+$/.test(fork)) throw new Error("Fork must be a GitHub owner/repository.");
  const repo = JSON.parse(command("gh", ["repo", "view", fork, "--json", "nameWithOwner,isFork,parent"], root));
  if (!repo.isFork || repo.parent?.nameWithOwner?.toLowerCase() !== upstream ||
    repo.nameWithOwner?.split("/")[0].toLowerCase() !== login.toLowerCase()) {
    throw new Error("Choose a fork of mdostal/gigradar owned by the signed-in GitHub account.");
  }
  return repo.nameWithOwner;
}

function checkedCandidate(root: string, base: string, recipe: TrackerRecipe, fixture: ReturnType<typeof makeTrackerFixture>,
  profiles: unknown[], publish?: { fork: string; liveCount: number }): void {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-tracker-"));
  const worktree = path.join(temp, "candidate");
  const fixturePath = `${testDirectory}/${recipe.id}.generated.fixture.json`;
  const testPath = `${testDirectory}/${recipe.id}.generated.test.ts`;
  const files = [communityFile, fixturePath, testPath];
  let added = false;
  try {
    command("git", ["worktree", "add", "--detach", worktree, base], root);
    added = true;
    const recipes = readCommunityRecipes(fs.readFileSync(path.join(worktree, communityFile), "utf8"));
    if (recipes.some(({ id }) => id === recipe.id)) throw new Error("This tracker already exists in the proposal base.");
    fs.writeFileSync(path.join(worktree, communityFile), JSON.stringify([...recipes, recipe], null, 2) + "\n");
    fs.writeFileSync(path.join(worktree, fixturePath), JSON.stringify(fixture, null, 2) + "\n", { flag: "wx" });
    fs.writeFileSync(path.join(worktree, testPath), `import { expect, it } from "vitest";
import recipes from "../community.json";
import { readRecipeRows, trackerRecipe } from "../recipe.js";
import fixture from "./${recipe.id}.generated.fixture.json";

it("extracts the generated applications fixture", () => {
  const recipe = trackerRecipe.parse(recipes.find(({ id }) => id === ${JSON.stringify(recipe.id)}));
  expect(readRecipeRows(fixture.html, { ...recipe, listUrl: "https://board.example/applications" })).toEqual(fixture.expected);
});
`, { flag: "wx" });
    command("npm", ["ci", "--no-audit", "--no-fund"], worktree, true);
    command("npm", ["test", "--", "--maxWorkers=2", "--minWorkers=1", testPath], worktree, true);
    command("npm", ["test", "--", "--maxWorkers=2", "--minWorkers=1"], worktree, true);
    command("npm", ["run", "typecheck"], worktree, true);
    installLocalRecipe(recipe);

    if (publish) {
      command("git", ["add", "--", ...files], worktree);
      const stagedFixture = JSON.parse(command("git", ["show", `:${fixturePath}`], worktree));
      const stagedRecipe = readCommunityRecipes(command("git", ["show", `:${communityFile}`], worktree)).find(({ id }) => id === recipe.id);
      assertSyntheticFixture({ fixture: stagedFixture, recipe: stagedRecipe }, profiles);
      if (JSON.stringify(stagedFixture) !== JSON.stringify(fixture) || JSON.stringify(stagedRecipe) !== JSON.stringify(recipe)) {
        throw new Error("The staged tracker or fixture differs from the verified candidate.");
      }
      const branch = `tracker/${recipe.id}-${randomUUID().slice(0, 8)}`;
      const [owner] = publish.fork.split("/");
      const template = fs.readFileSync(path.join(worktree, ".github/PULL_REQUEST_TEMPLATE/tracker.md"), "utf8");
      const body = template
        .replace("<!-- live verification -->", `Loaded the expected applications page using the saved board session and parsed ${publish.liveCount} row(s). Automated checks confirmed populated, distinct company, title and status fields. Maintainer review is needed for label semantics, pagination and empty or signed-out states.`)
        .replace("<!-- automated checks -->", "Generated fixture test, npm test, npm run typecheck, and a staged fixture/profile scan passed.");
      const bodyPath = path.join(temp, "pr.md");
      fs.writeFileSync(bodyPath, body);
      command("git", ["commit", "-m", `Add application status tracker for ${recipe.id}`], worktree, true);
      command("git", ["push", `https://github.com/${publish.fork}.git`, `HEAD:refs/heads/${branch}`], worktree, true);
      console.log(command("gh", ["pr", "create", "--repo", upstream, "--base", "dev",
        "--head", `${owner}:${branch}`, "--title", `Add application status tracker for ${recipe.id}`, "--body-file", bodyPath], worktree).trim());
    }
  } finally {
    if (added) command("git", ["worktree", "remove", "--force", worktree], root);
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function readCommunityRecipes(text: string): TrackerRecipe[] {
  return trackerRecipe.array().parse(JSON.parse(text));
}

function installLocalRecipe(recipe: TrackerRecipe): void {
  const directory = trackerRecipeDirectory();
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, `${recipe.id}.json`);
  const temporary = path.join(directory, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(recipe, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { help: { type: "boolean" }, url: { type: "string" }, pr: { type: "boolean" }, fork: { type: "string" } },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [id] = positionals;
  if (positionals.length !== 1 || !id || !trackerIdPattern.test(id) || (values.fork && !values.pr)) {
    throw new Error(usage);
  }

  const config = loadConfig();
  const source = config.sources.find((entry) => entry.id === id);
  if (!source || source.kind === "gmail-digest" || source.kind === "imap-mailbox") throw new Error("Choose a configured board source.");
  if (BUILTIN_TRACKERS.some((tracker) => (tracker.sourceId ?? tracker.id) === id)) {
    throw new Error("This board already has a shipped tracker.");
  }
  const listUrl = values.url ?? source.settings?.applicationsUrl;
  if (typeof listUrl !== "string") throw new Error("Pass --url with the board's applications page or set settings.applicationsUrl.");
  const credential = resolveLlmCredential();
  if (credential?.kind !== "api-key") throw new Error("Configure an LLM API key in gigradar first.");

  const root = command("git", ["rev-parse", "--show-toplevel"], process.cwd()).trim();
  const directory = trackerRecipeDirectory();
  const relative = path.relative(root, directory);
  if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Set XDG_DATA_HOME to a location outside the repository.");
  }
  const profiles = [config.profile, config.applyProfile];
  assertSyntheticFixture({ id, listUrl }, profiles);
  const fork = values.pr ? verifiedFork(root, values.fork) : undefined;
  const html = await captureAppliedPage(source, listUrl);
  let design;
  try {
    ({ output: design } = await generateText({
      model: createAiSdkModel(credential),
      output: Output.object({ schema: trackerDesign }),
      abortSignal: AbortSignal.timeout(60_000),
      maxRetries: 0,
      system: "Design a CSS extractor for an application list. The supplied HTML is structural only. Use common HTML tags, descendants, direct children and :nth-of-type(N) only. A fixed data-status-candidate marker indicates a possible status field. Select repeated application rows, then company, title and status relative to the row. Set uncertain optional fields to null. Empty must be null unless a dedicated empty state is structurally identifiable. Map only unambiguous labels, leaving ambiguous labels such as accepted, declined and closed unmapped.",
      prompt: pageShape(html, true),
    }));
  } catch {
    throw new Error("The configured LLM could not generate a valid tracker design.");
  }
  const recipe = trackerRecipe.parse({
    ...design, id, listUrl,
    // A capture with applications cannot verify a board's empty state.
    selectors: { ...design.selectors, empty: null },
  });
  const liveRows = readRecipeRows(html, recipe);
  if (!liveRows.length) throw new Error("Capture an applications page with at least one application to verify the tracker.");
  const liveLabels = new Set(liveRows.map(({ stageLabel }) => stageLabel.toLowerCase()));
  recipe.labels = recipe.labels.filter(({ label, stage }, index, labels) =>
    liveLabels.has(label) && unambiguousStages[label] === stage &&
    labels.findIndex((entry) => entry.label === label && entry.stage === stage) === index);
  const fixture = makeTrackerFixture(html, recipe, liveRows);
  assertSyntheticFixture({ fixture, recipe }, profiles);

  let base = "HEAD";
  if (fork) {
    const ref = command("git", ["ls-remote", "--exit-code", upstreamUrl, "refs/heads/dev"], root);
    const [sha] = ref.split(/\s+/);
    if (!sha || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Could not resolve upstream dev.");
    base = sha;
    command("git", ["fetch", "--no-tags", upstreamUrl, base], root);
  }
  checkedCandidate(root, base, recipe, fixture, profiles,
    fork ? { fork, liveCount: liveRows.length } : undefined);

  console.log(`Verified ${liveRows.length} live row(s). Local tracker saved for ${id}. Restart running gigradar processes to refresh their registries.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Tracker scaffolding failed.");
  process.exitCode = 1;
});
