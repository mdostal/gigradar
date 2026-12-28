// Readable copies of stored resumes (#689). A stored resume is encrypted on
// disk, so a page can only upload a decrypted copy of it. Every copy lives
// in one private folder, `<data dir>/resume-uploads/`, in a folder of its
// own named after the process that made it. A copy is deleted as soon as
// its run has closed the page. It stays only while a page is left open for
// a person, because a browser reads the file when the form is sent.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getApplyItem, type DbOption } from "../store/index.js";
import { getDefaultDataDir } from "../store/path.js";
import type { ResumeAttachment } from "../submit/adapter.js";
import type { OpenPage } from "./engine/types.js";

/** Beside a copy whose T3 tab was left open: which tab, and for which queue item. */
const TAB_FILE = "open-tab.json";
/** Nothing says that a T3 tab was closed, so its copy is not kept longer than this. */
const TAB_COPY_MS = 24 * 60 * 60 * 1000;

const copiesDir = (): string => path.join(getDefaultDataDir(), "resume-uploads");

/** The copies this process still needs. They go when it exits: its own browser goes with it. */
const inUse = new Set<string>();
let cleansOnExit = false;

export interface ResumeCopy {
  fileRef: string;
  remove(): void;
  /** Keeps the copy while `page` waits for a person to finish queue item `queueId`. */
  keepFor(page: OpenPage, queueId: number): void;
}

/** Writes the copy (folders 700, file 600). Throws when it cannot, and then leaves nothing behind. */
export function writeResumeCopy({ data, fileName }: Pick<ResumeAttachment, "data" | "fileName">): ResumeCopy {
  const dir = path.join(copiesDir(), `${process.pid}-${randomUUID()}`);
  const fileRef = path.join(dir, fileName);
  const remove = () => {
    inUse.delete(dir);
    removeDir(dir);
  };
  if (!cleansOnExit) {
    cleansOnExit = true;
    process.once("exit", () => inUse.forEach(removeDir));
  }
  inUse.add(dir);
  try {
    fs.mkdirSync(copiesDir(), { recursive: true, mode: 0o700 });
    fs.chmodSync(copiesDir(), 0o700);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(fileRef, data, { mode: 0o600 });
  } catch (e) {
    remove();
    throw e;
  }
  return {
    fileRef,
    remove,
    keepFor(page, queueId) {
      if (page.kind === "page") {
        page.onClosed?.(remove);
        return;
      }
      if (!page.tabId) return remove();
      try {
        fs.writeFileSync(path.join(dir, TAB_FILE), JSON.stringify({ tabId: page.tabId, queueId }), { mode: 0o600 });
        inUse.delete(dir);
      } catch {
        // Without the note the copy stays this process's own, and goes with it.
      }
    },
  };
}

/**
 * Deletes the copies no open page needs: those of a process that is gone,
 * and those of a T3 tab whose application no longer waits for a person,
 * that is about to be used again (`reusedTabId`), or that is a day old.
 */
export function sweepResumeCopies(opts: DbOption & { reusedTabId?: string } = {}): void {
  let names: string[];
  try {
    names = fs.readdirSync(copiesDir());
  } catch {
    return; // No copy was ever made here.
  }
  for (const name of names) {
    const dir = path.join(copiesDir(), name);
    if (!isNeeded(dir, opts)) removeDir(dir);
  }
}

function isNeeded(dir: string, opts: DbOption & { reusedTabId?: string }): boolean {
  if (inUse.has(dir)) return true;
  try {
    const age = Date.now() - fs.statSync(dir).mtimeMs;
    if (age > os.uptime() * 1000) return false; // From before a restart: no page is left, and the process id may be another's.
    const tab = readTab(dir);
    if (!tab) return isOtherLiveProcess(Number.parseInt(path.basename(dir), 10));
    return age <= TAB_COPY_MS && tab.tabId !== opts.reusedTabId && getApplyItem(tab.queueId, opts)?.state === "parked";
  } catch {
    return false;
  }
}

function readTab(dir: string): { tabId: string; queueId: number } | undefined {
  const file = path.join(dir, TAB_FILE);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

function isOtherLiveProcess(pid: number): boolean {
  // This process knows its own copies, so another with its id is of an earlier process.
  if (!(pid > 0) || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // A copy that cannot be deleted now must not stop a run. The next one tries again.
  }
}
