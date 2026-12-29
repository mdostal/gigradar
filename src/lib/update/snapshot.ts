// Snapshots taken before an update (#667).
//
// A snapshot is a folder under `<dataDir>/snapshots/<id>/` with a copy of
// the store made by SQLite itself (the online backup API, or `VACUUM INTO`
// on a Node without it), the config files byte for byte, and a
// `snapshot.json` that lists each file with its SHA-256. Config files stay
// exactly as they are on disk: `env:` references stay references, and
// encrypted files stay encrypted. A `.env` or session file that is still
// plaintext (written before the vault existed) holds secret values, so it
// is not copied: the record marks it `kept`, and a restore leaves it as it
// is. The vault key is not copied either; it lives
// apart from the data on purpose (src/lib/security/key-path.ts), and a
// restore on the same install uses the same key.
//
// A snapshot only counts once it was opened and checked: the store copy
// passes `PRAGMA integrity_check` and every file matches its recorded hash.
// An update must not go on with a snapshot that failed that check.
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isEncryptedEnvelope } from "../security/vault.js";
import type { StoredSchema } from "../store/schema-version.js";

const nodeRequire = createRequire(import.meta.url);

export const SNAPSHOT_DIR_NAME = "snapshots";
export const DEFAULT_SNAPSHOT_RETENTION_DAYS = 14;
const SNAPSHOT_FILE = "snapshot.json";
const STORE_COPY = "gigs.db";

/** Config files kept next to the store, copied as they are. Missing ones are recorded as absent. */
export const SNAPSHOT_CONFIG_FILES = ["config.json", ".env", "update-channel.json"] as const;
const SESSION_FILE_SUFFIX = "-session.json";

export interface SnapshotLocation {
  /** The data directory holding config.json and, by default, the store. */
  dataDir: string;
  /** The live store file. */
  dbPath: string;
}

export interface SnapshotFile {
  name: string;
  /** Null when the file did not exist when the snapshot was taken; a restore removes it. */
  sha256: string | null;
  bytes: number;
  /** A plaintext secret file, not copied; a restore leaves it as it is. */
  kept?: true;
}

export interface SnapshotRecord {
  id: string;
  createdAt: string;
  expiresAt: string;
  fromVersion: string;
  toVersion: string;
  /** The schema marks in the store copy, or null for a store that never recorded one. */
  schema: StoredSchema | null;
  /** `backup` (SQLite's online backup) or `vacuum-into`. */
  method: "backup" | "vacuum-into";
  store: SnapshotFile;
  files: SnapshotFile[];
}

export interface SnapshotListing extends SnapshotRecord {
  dir: string;
  expired: boolean;
}

export class SnapshotError extends Error {
  constructor(message: string, readonly problems: string[] = []) {
    super(problems.length > 0 ? `${message}: ${problems.join("; ")}` : message);
    this.name = "SnapshotError";
  }
}

/** The store or a file was already replaced when the restore failed: the data is part old, part new. */
export class PartialRestoreError extends Error {
  constructor(id: string, cause: unknown) {
    super(`snapshot ${id} was only partly put back (${cause instanceof Error ? cause.message : String(cause)}); restore it again`);
    this.name = "PartialRestoreError";
  }
}

function sqlite(): typeof import("node:sqlite") {
  return nodeRequire("node:sqlite") as typeof import("node:sqlite");
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function snapshotsDir(location: SnapshotLocation): string {
  return path.join(location.dataDir, SNAPSHOT_DIR_NAME);
}

/** config.json, .env, the channel file and every `*-session.json` in the data directory. */
function configFileNames(dataDir: string): string[] {
  const sessions = fs.existsSync(dataDir)
    ? fs.readdirSync(dataDir).filter((name) => name.endsWith(SESSION_FILE_SUFFIX)).sort()
    : [];
  return [...SNAPSHOT_CONFIG_FILES, ...sessions];
}

async function copyStore(dbPath: string, dest: string, prefer: SnapshotRecord["method"]): Promise<SnapshotRecord["method"]> {
  const { DatabaseSync, backup } = sqlite();
  const source = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (prefer === "backup" && typeof backup === "function") {
      await backup(source, dest);
      return "backup";
    }
    // Node before 22.16 has no backup(); VACUUM INTO also writes a consistent copy from one read transaction.
    source.exec(`VACUUM INTO '${dest.replaceAll("'", "''")}'`);
    return "vacuum-into";
  } finally {
    source.close();
  }
}

function readSchemaMarks(db: DatabaseSync): StoredSchema | null {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'store_meta'").get();
  if (!table) return null;
  const rows = db.prepare("SELECT key, value FROM store_meta WHERE key IN ('schema_version', 'oldest_reader')").all() as Array<{ key: string; value: number }>;
  const value = (key: string) => rows.find((row) => row.key === key)?.value;
  const version = value("schema_version");
  if (version === undefined) return null;
  return { version: Number(version), oldestReader: Number(value("oldest_reader") ?? version) };
}

/** Opens the store copy read-only and checks it. Returns its schema marks and any problems. */
function checkStoreCopy(file: string): { schema: StoredSchema | null; problems: string[] } {
  if (!fs.existsSync(file)) return { schema: null, problems: ["the store copy is missing"] };
  let db: DatabaseSync | undefined;
  try {
    db = new (sqlite().DatabaseSync)(file, { readOnly: true });
    const result = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    const messages = result.map((row) => String(Object.values(row)[0]));
    const problems = messages.length === 1 && messages[0] === "ok" ? [] : messages.map((m) => `store copy: ${m}`);
    return { schema: readSchemaMarks(db), problems };
  } catch (error) {
    return { schema: null, problems: [`the store copy does not open: ${error instanceof Error ? error.message : String(error)}`] };
  } finally {
    db?.close();
  }
}

/** Files that hold secret values: copied only while they are encrypted. */
function holdsSecrets(name: string): boolean {
  return name === ".env" || name.endsWith(SESSION_FILE_SUFFIX);
}

function checkFile(dir: string, file: SnapshotFile): string[] {
  const copy = path.join(dir, "files", file.name);
  if (file.sha256 === null || file.kept) return fs.existsSync(copy) ? [`${file.name} was absent but a copy exists`] : [];
  if (!fs.existsSync(copy)) return [`${file.name} is missing`];
  return sha256(copy) === file.sha256 ? [] : [`${file.name} does not match its recorded hash`];
}

/** Reads `snapshot.json` in `dir`, or null when it is missing or not a snapshot record. */
export function readSnapshotRecord(dir: string): SnapshotRecord | null {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, SNAPSHOT_FILE), "utf8")) as SnapshotRecord;
    return typeof record.id === "string" && Array.isArray(record.files) && record.store ? record : null;
  } catch {
    return null;
  }
}

/** Opens and checks a snapshot. An empty list means it can be restored. */
export function verifySnapshot(dir: string): string[] {
  const record = readSnapshotRecord(dir);
  if (!record) return ["snapshot.json is missing or unreadable"];
  const store = path.join(dir, STORE_COPY);
  const problems = [...checkStoreCopy(store).problems];
  if (problems.length === 0 && sha256(store) !== record.store.sha256) problems.push("the store copy does not match its recorded hash");
  for (const file of record.files) problems.push(...checkFile(dir, file));
  return problems;
}

export interface CreateSnapshotOptions {
  fromVersion: string;
  toVersion: string;
  retentionDays?: number;
  now?: Date;
  /** For tests: force the `VACUUM INTO` path that Node before 22.16 takes. */
  method?: SnapshotRecord["method"];
}

/**
 * Takes a snapshot of the store and config and checks it before returning.
 * Throws a SnapshotError, and leaves nothing behind, when the check fails.
 */
export async function createSnapshot(location: SnapshotLocation, opts: CreateSnapshotOptions): Promise<SnapshotListing> {
  const now = opts.now ?? new Date();
  const retentionDays = opts.retentionDays ?? DEFAULT_SNAPSHOT_RETENTION_DAYS;
  if (!fs.existsSync(location.dbPath)) throw new SnapshotError(`there is no store at ${location.dbPath} to snapshot`);
  const id = `${now.toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = path.join(snapshotsDir(location), id);
  fs.mkdirSync(path.join(dir, "files"), { recursive: true, mode: 0o700 });
  try {
    const storeCopy = path.join(dir, STORE_COPY);
    const method = await copyStore(location.dbPath, storeCopy, opts.method ?? "backup");
    const checked = checkStoreCopy(storeCopy);
    if (checked.problems.length > 0) throw new SnapshotError("the store copy failed its check", checked.problems);

    const files = configFileNames(location.dataDir).map((name): SnapshotFile => {
      const source = path.join(location.dataDir, name);
      if (!fs.existsSync(source)) return { name, sha256: null, bytes: 0 };
      if (holdsSecrets(name) && !isEncryptedEnvelope(fs.readFileSync(source, "utf8"))) return { name, sha256: null, bytes: 0, kept: true };
      const copy = path.join(dir, "files", name);
      fs.copyFileSync(source, copy);
      fs.chmodSync(copy, 0o600);
      return { name, sha256: sha256(source), bytes: fs.statSync(source).size };
    });
    const record: SnapshotRecord = {
      id,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + retentionDays * 86_400_000).toISOString(),
      fromVersion: opts.fromVersion,
      toVersion: opts.toVersion,
      schema: checked.schema,
      method,
      store: { name: STORE_COPY, sha256: sha256(storeCopy), bytes: fs.statSync(storeCopy).size },
      files,
    };
    fs.writeFileSync(path.join(dir, SNAPSHOT_FILE), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });

    const problems = verifySnapshot(dir);
    if (problems.length > 0) throw new SnapshotError("the snapshot failed its check", problems);
    return { ...record, dir, expired: false };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error instanceof SnapshotError ? error : new SnapshotError(`the snapshot could not be taken: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Every snapshot, newest first. Folders without a readable record are left out. */
export function listSnapshots(location: SnapshotLocation, now = new Date()): SnapshotListing[] {
  const root = snapshotsDir(location);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .map((name) => {
      const dir = path.join(root, name);
      const record = readSnapshotRecord(dir);
      return record ? { ...record, dir, expired: Date.parse(record.expiresAt) <= now.getTime() } : null;
    })
    .filter((listing): listing is SnapshotListing => listing !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Deletes expired snapshots and returns their ids. */
export function pruneSnapshots(location: SnapshotLocation, now = new Date()): string[] {
  const expired = listSnapshots(location, now).filter((snapshot) => snapshot.expired);
  for (const snapshot of expired) fs.rmSync(snapshot.dir, { recursive: true, force: true });
  return expired.map((snapshot) => snapshot.id);
}

/** Copies `source` over `dest` through a temp file in the same folder, so a crash never leaves half a file. */
function replaceFile(source: string, dest: string): void {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.restore-${crypto.randomUUID()}`);
  fs.copyFileSync(source, tmp);
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, dest);
}

/**
 * Puts a snapshot back. Every program that opens the store must be stopped
 * first: the store file is replaced, not written through SQLite. Checks the
 * snapshot before touching anything and throws a SnapshotError when it fails.
 */
export function restoreSnapshot(location: SnapshotLocation, id: string): SnapshotRecord {
  const dir = path.join(snapshotsDir(location), id);
  if (path.dirname(dir) !== snapshotsDir(location)) throw new SnapshotError(`not a snapshot id: ${id}`);
  const problems = verifySnapshot(dir);
  if (problems.length > 0) throw new SnapshotError(`snapshot ${id} cannot be restored`, problems);
  const record = readSnapshotRecord(dir)!;

  fs.mkdirSync(path.dirname(location.dbPath), { recursive: true });
  try {
    // The old WAL and shared-memory files belong to the replaced store. They
    // go first: a crash in between must not leave the restored store beside them.
    for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${location.dbPath}${suffix}`, { force: true });
    replaceFile(path.join(dir, STORE_COPY), location.dbPath);
    for (const file of record.files) {
      const dest = path.join(location.dataDir, file.name);
      if (file.kept) continue;
      if (file.sha256 === null) fs.rmSync(dest, { force: true });
      else replaceFile(path.join(dir, "files", file.name), dest);
    }
  } catch (error) {
    throw new PartialRestoreError(id, error);
  }
  return record;
}
