// Git commit summaries as episodes (PANT-2180, optional). For each repo the
// owner lists in config, the owner's commits are grouped by ISO week into
// one episode per repo and week ("what I shipped"), so consolidation can
// propose the skills and projects the work practised. The repos and author
// addresses come from the owner's config; nothing is hardcoded.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { upsertEpisode } from "../store/episodes.js";
import type { DbOption } from "../store/gigs.js";

export const GIT_SOURCE = "git";
const run = promisify(execFile);

export interface GitRepoConfig {
  /** Absolute path to a local clone. */
  path: string;
  /** Display name; defaults to the directory name. */
  name?: string;
}

export interface GitCommit {
  sha: string;
  date: string;
  subject: string;
  files: string[];
}

export type GitLogFn = (repoPath: string, args: { since: string; authors: string[] }) => Promise<string>;

const FIELD = "\x1f";
const RECORD = "\x1e";

/** Runs `git log` for the given authors since a date; the output is parsed by parseGitLog(). */
export const defaultGitLog: GitLogFn = async (repoPath, { since, authors }) => {
  const args = ["-C", repoPath, "log", "--no-merges", `--since=${since}`, `--pretty=format:${RECORD}%H${FIELD}%cI${FIELD}%s`, "--name-only"];
  for (const author of authors) args.push(`--author=${author}`);
  const { stdout } = await run("git", args, { maxBuffer: 32 * 1024 * 1024 });
  return stdout;
};

export function parseGitLog(output: string): GitCommit[] {
  return output
    .split(RECORD)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const [head = "", ...rest] = chunk.split("\n");
      const [sha = "", date = "", subject = ""] = head.split(FIELD);
      return { sha, date, subject, files: rest.map((line) => line.trim()).filter(Boolean) };
    })
    .filter((commit) => commit.sha && commit.date);
}

/** ISO week label ("2026-W49") of a timestamp, in UTC. */
export function isoWeek(timestamp: string): string {
  const date = new Date(timestamp);
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const weekday = day.getUTCDay() || 7;
  day.setUTCDate(day.getUTCDate() + 4 - weekday);
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((day.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The file extensions a week touched, most used first: a hint at the languages practised. */
function extensions(commits: GitCommit[]): string[] {
  const counts = new Map<string, number>();
  for (const file of commits.flatMap((commit) => commit.files)) {
    const ext = path.extname(file).toLowerCase();
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8).map(([ext]) => ext);
}

export interface GitSyncOptions extends DbOption {
  repos: GitRepoConfig[];
  /** The owner's commit author addresses or names. Used as a filter only; never stored. */
  authors: string[];
  /** How far back to read (days). Default 21: the current week and the two before, so a late push still lands. */
  days?: number;
  gitLog?: GitLogFn;
  now?: string;
}

export interface GitSyncResult {
  repos: number;
  episodes: number;
  inserted: number;
  updated: number;
  errors: string[];
}

/**
 * Writes one episode per repo and ISO week with the owner's commits in it,
 * keyed `repo:<name>:<week>`. A week re-read with the same commits changes
 * nothing; a week with new commits is updated in place.
 */
export async function syncGitEpisodes(opts: GitSyncOptions): Promise<GitSyncResult> {
  const result: GitSyncResult = { repos: 0, episodes: 0, inserted: 0, updated: 0, errors: [] };
  if (!opts.repos.length || !opts.authors.length) return result;
  const now = new Date(opts.now ?? Date.now());
  const since = new Date(now.getTime() - (opts.days ?? 21) * 86_400_000).toISOString();
  for (const repo of opts.repos) {
    const name = repo.name?.trim() || path.basename(path.resolve(repo.path));
    try {
      const commits = parseGitLog(await (opts.gitLog ?? defaultGitLog)(repo.path, { since, authors: opts.authors }));
      result.repos++;
      const byWeek = new Map<string, GitCommit[]>();
      for (const commit of commits) byWeek.set(isoWeek(commit.date), [...(byWeek.get(isoWeek(commit.date)) ?? []), commit]);
      for (const [week, list] of [...byWeek.entries()].sort()) {
        const sorted = [...list].sort((a, b) => a.date.localeCompare(b.date) || a.sha.localeCompare(b.sha));
        const exts = extensions(sorted);
        const body = [
          `# ${name}: ${week}`,
          "",
          `${sorted.length} commit${sorted.length === 1 ? "" : "s"}${exts.length ? `; files touched: ${exts.join(", ")}` : ""}.`,
          "",
          ...sorted.map((commit) => `- ${commit.date.slice(0, 10)} ${commit.subject} (${commit.sha.slice(0, 8)})`),
          "",
        ].join("\n");
        const { status } = upsertEpisode(
          {
            source: GIT_SOURCE,
            externalId: `repo:${name}:${week}`,
            occurredAt: sorted[sorted.length - 1]!.date,
            title: `${name} commits, ${week}`,
            participants: [],
            body,
            metadata: { repo: name, week, commits: sorted.length, extensions: exts },
          },
          { db: opts.db, now: opts.now },
        );
        result.episodes++;
        if (status === "inserted") result.inserted++;
        if (status === "updated") result.updated++;
      }
    } catch (error) {
      result.errors.push(`${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
  return result;
}
