// Fixture for process-heartbeat.test.ts: a real process that runs until its
// stdin closes. Modes: `heartbeat`, `plain` (no heartbeat, for comparison),
// `heartbeat-slow` and `plain-slow` (own SIGTERM handler, like Next's
// graceful stop), `lock` (holds the store's write lock).
import { openIsolatedDb } from "../../../store/db.js";
import { startProcessHeartbeat } from "../../code-freshness.js";

const mode = process.argv[2] ?? "";
if (mode.endsWith("-slow")) process.on("SIGTERM", () => setTimeout(() => process.exit(7), 200));
if (mode.startsWith("heartbeat")) startProcessHeartbeat("scheduler");
// Kept in a module variable that the "end" handler reads: a connection nobody
// refers to can be garbage collected, which closes it and frees the lock.
const locker = mode === "lock" ? openIsolatedDb(process.env.GIGRADAR_DB_PATH) : undefined;
locker?.exec("BEGIN IMMEDIATE");

process.stdin.resume();
process.stdin.on("end", () => { locker?.close(); process.exitCode = 3; });
process.stdout.write("ready\n");
