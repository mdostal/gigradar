// The MemoryBackend contract (#255), run against the built-in SQLite
// backend and the in-memory fake. A plugin backend runs the same suite
// from its own test file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Registers the "answer" kind with the local backend.
import "../../apply/answer-memory.js";
import { closeDb, getDb } from "../../store/db.js";
import { localMemoryBackend } from "../local-backend.js";
import { describeMemoryBackendContract } from "../testing/contract.js";
import { createInMemoryBackend } from "../testing/in-memory-backend.js";

let tmpDir: string | undefined;

describeMemoryBackendContract("built-in SQLite store", {
  create() {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gigradar-memory-contract-"));
    return localMemoryBackend({ db: getDb({ path: path.join(tmpDir, "gigs.db") }) });
  },
  dispose() {
    closeDb();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  },
});

describeMemoryBackendContract("in-memory fake", {
  create: () => createInMemoryBackend(),
  otherKind: "note",
});
