// Fixture for process-heartbeat.test.ts: a real process that runs until its
// stdin closes. Modes: `heartbeat`, `plain` (no heartbeat, for comparison),
// `heartbeat-slow` and `plain-slow` (own SIGTERM handler, like Next's
// graceful stop), `lock` (holds the store's write lock).
import { openIsolatedDb } from "../../../store/db.js";
import { startProcessHeartbeat } from "../../code-freshness.js";

const mode = process.argv[2] ?? "";
if (mode.endsWith("-slow")) process.on("SIGTERM", () => setTimeout(() => process.exit(7), 200));
if (mode.startsWith("heartbeat")) startProcessHeartbeat("scheduler");
if (mode === "lock") openIsolatedDb(process.env.GIGRADAR_DB_PATH).exec("BEGIN IMMEDIATE");

process.stdin.resume();
process.stdin.on("end", () => { process.exitCode = 3; });
process.stdout.write("ready\n");
