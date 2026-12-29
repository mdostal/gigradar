// Search profiles (#660): one install runs separate job searches for more
// than one person. The install's own search is the default profile; every
// other profile is one entry in `<install data dir>/profiles.json` and one
// data directory `<install data dir>/profiles/<id>/` with its own
// config.json (profile, needs, rates, sources, submit policy, kill switch),
// .env, sessions, resumes, answers and gigs.db. Nothing in a profile's
// directory is read while another profile is active (see
// store/profile-context.ts), and removing a profile deletes the directory.
// Sign-ins kept in Portunus are filed under the profile's own account (see
// auth/session-backend.ts) and are removed with it; Pantheon vault entries
// are read-only to gigradar and filed under their own project tag.
//
// The registry holds no personal data beyond a label and the consent
// record; it is encrypted at rest like config.json.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { removePortunusEntriesForProfile } from "../auth/session-backend.js";
import { forgetProfileEnv, getEnvPath, hasAnyEncryptedFile } from "../config/load.js";
import { forgetProfileMemoryBackends } from "../memory/index.js";
import { readRawConfig, saveConfig } from "../config/save.js";
import { getSource } from "../sources/source.js";
import { decrypt, encrypt, getOrCreateKey, isEncryptedEnvelope } from "../security/vault.js";
import { closeProfileDb } from "../store/db.js";
import { getInstallDataDir, profileDataDir } from "../store/path.js";
import { activeProfileId, assertValidProfileId, DEFAULT_PROFILE_ID, runInProfile } from "../store/profile-context.js";
import type { SourceConfig } from "../types.js";

export type ProfileStatus = "active" | "paused";

/** What the person agreed to when the owner added their search. */
export interface ProfileConsent {
  /** ISO time the owner recorded the agreement. */
  agreedAt: string;
  /** Who recorded it: the install's owner (people have no logins of their own). */
  recordedBy: "owner";
  /** What may be sent for this person, in the owner's words (e.g. "name", "resume", "rate"). */
  mayShare: string[];
  note?: string;
}

export interface SearchProfile {
  id: string;
  label: string;
  status: ProfileStatus;
  createdAt: string;
  /** Absent only on the default profile: the owner runs their own search. */
  consent?: ProfileConsent;
  isDefault: boolean;
}

interface RegistryEntry {
  id: string;
  label: string;
  status: ProfileStatus;
  createdAt: string;
  consent: ProfileConsent;
}

interface RegistryDocument {
  version: 1;
  profiles: RegistryEntry[];
}

const REGISTRY_FILE = "profiles.json";
const DEFAULT_LABEL = "Owner";

function registryPath(): string {
  return path.join(getInstallDataDir(), REGISTRY_FILE);
}

function readRegistry(): RegistryDocument {
  let raw: string;
  try {
    raw = fs.readFileSync(registryPath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, profiles: [] };
    throw e;
  }
  // The registry sits in the install's directory, so the default profile's files decide whether a key must already exist.
  runInProfile(DEFAULT_PROFILE_ID, () => getOrCreateKey(hasAnyEncryptedFile));
  const text = isEncryptedEnvelope(raw) ? decrypt(raw) : raw;
  const parsed = JSON.parse(text) as Partial<RegistryDocument>;
  return { version: 1, profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [] };
}

function writeRegistry(doc: RegistryDocument): void {
  const file = registryPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  runInProfile(DEFAULT_PROFILE_ID, () => getOrCreateKey(hasAnyEncryptedFile));
  const tmp = path.join(path.dirname(file), `.${REGISTRY_FILE}.tmp-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, encrypt(`${JSON.stringify(doc, null, 2)}\n`), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function defaultProfile(): SearchProfile {
  return { id: DEFAULT_PROFILE_ID, label: DEFAULT_LABEL, status: "active", createdAt: "", isDefault: true };
}

function toProfile(entry: RegistryEntry): SearchProfile {
  return { ...entry, isDefault: false };
}

/** Every search profile, the default (the owner's own) first. */
export function listProfiles(): SearchProfile[] {
  return [defaultProfile(), ...readRegistry().profiles.map(toProfile)];
}

export function getProfile(id: string): SearchProfile | undefined {
  return listProfiles().find((p) => p.id === id);
}

/** True when the install runs more than its own search. */
export function hasOtherProfiles(): boolean {
  return readRegistry().profiles.length > 0;
}

/** The profile the current call runs for, with its label. Throws on an id that is not registered. */
export function activeProfile(): SearchProfile {
  return requireProfile(activeProfileId());
}

export function requireProfile(id: string): SearchProfile {
  const found = getProfile(id);
  if (!found) throw new Error(`search profile "${id}" does not exist`);
  return found;
}

/** Profiles a scan runs for after the default one: registered and not paused. */
export function activeOtherProfiles(): SearchProfile[] {
  return readRegistry().profiles.filter((p) => p.status === "active").map(toProfile);
}

/** A source runs for a new profile from the start only when it needs no sign-in and holds no secret. */
const PRIVATE_KINDS = new Set(["custom-llm", "gmail-digest", "imap-mailbox", "workday"]);

/**
 * The owner's sources a new profile may start with: public boards only.
 * Anything signed in, keyed, or pointing at a mailbox stays the owner's;
 * the new profile adds its own.
 */
export function shareableSources(sources: readonly SourceConfig[], authOf: (id: string) => string | undefined): SourceConfig[] {
  return sources
    .filter((s) => !(s.kind && PRIVATE_KINDS.has(s.kind)))
    .filter((s) => authOf(s.id) === "none")
    .filter((s) => !Object.values(s.settings ?? {}).some((v) => typeof v === "string" && v.startsWith("env:")))
    .map((s) => structuredClone(s));
}

export interface AddProfileInput {
  /** Directory-safe id; derived from the label when omitted. */
  id?: string;
  label: string;
  /** The person's own profile: name, roles, skills, timezone (no data is copied from the owner's). */
  person: { name: string; roles: string[]; skills: string[]; timezone: string };
  /** Their needs groups (rates, location, engagement types), same shape as config.groups. */
  groups: unknown[];
  /** Required: what the person agreed to. */
  consent: { mayShare: string[]; note?: string };
  /** Source ids with their auth; defaults to the adapters registered in this process (unregistered ones are not shared). */
  authOf?: (id: string) => string | undefined;
}

export function slugifyProfileId(label: string): string {
  return label
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

/**
 * Adds a search profile. It starts in `manual` submit mode (nothing is sent
 * until the owner chooses otherwise for this person), with no auto-fire
 * rules, the owner's public sources only, and the consent recorded.
 */
export function addProfile(input: AddProfileInput): SearchProfile {
  const label = input.label.trim();
  if (!label) throw new Error("a search profile needs a label");
  const id = assertValidProfileId(input.id?.trim() || slugifyProfileId(label));
  if (id === DEFAULT_PROFILE_ID) throw new Error(`"${DEFAULT_PROFILE_ID}" is the install's own profile`);
  const mayShare = input.consent.mayShare.map((s) => s.trim()).filter(Boolean);
  if (mayShare.length === 0) {
    throw new Error("record what the person agreed may be sent for them (consent.mayShare) before adding their search");
  }

  const doc = readRegistry();
  if (doc.profiles.some((p) => p.id === id)) throw new Error(`search profile "${id}" already exists`);
  const dir = profileDataDir(id);
  if (fs.existsSync(dir)) throw new Error(`search profile "${id}" already has a data directory; remove it first`);

  const authOf = input.authOf ?? ((sourceId: string) => getSource(sourceId)?.auth);
  const ownerSources = runInProfile(DEFAULT_PROFILE_ID, () => readRawConfig().sources);
  const sources = shareableSources(Array.isArray(ownerSources) ? (ownerSources as SourceConfig[]) : [], authOf);

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const saved = runInProfile(id, () =>
    saveConfig({
      profile: input.person,
      groups: input.groups,
      sources,
      submitPolicy: { default: "manual" },
      autoFire: { killSwitch: false, rules: [] },
    }),
  );
  if (!saved.ok) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(saved.error);
  }

  const entry: RegistryEntry = {
    id,
    label,
    status: "active",
    createdAt: new Date().toISOString(),
    consent: {
      agreedAt: new Date().toISOString(),
      recordedBy: "owner",
      mayShare,
      ...(input.consent.note?.trim() ? { note: input.consent.note.trim() } : {}),
    },
  };
  writeRegistry({ ...doc, profiles: [...doc.profiles, entry] });
  return toProfile(entry);
}

function setStatus(id: string, status: ProfileStatus): SearchProfile {
  if (id === DEFAULT_PROFILE_ID) {
    throw new Error("the owner's own profile cannot be paused; use the kill switch to stop its submissions");
  }
  const doc = readRegistry();
  const entry = doc.profiles.find((p) => p.id === id);
  if (!entry) throw new Error(`search profile "${id}" does not exist`);
  entry.status = status;
  writeRegistry(doc);
  return toProfile(entry);
}

/** A paused profile is skipped by scans and refused by the submit engine. Its data stays. */
export function pauseProfile(id: string): SearchProfile {
  return setStatus(id, "paused");
}

export function resumeProfile(id: string): SearchProfile {
  return setStatus(id, "active");
}

/** True when `id` is a registered, paused profile. The default profile is never paused. */
export function isProfilePaused(id: string): boolean {
  if (id === DEFAULT_PROFILE_ID) return false;
  return readRegistry().profiles.find((p) => p.id === id)?.status === "paused";
}

/**
 * Removes a profile and deletes that person's data: their config, .env,
 * sessions, resumes, answers, drafts, applications and mail outcomes all
 * live in the profile's directory, and their Portunus sign-ins and mail
 * tokens live under the profile's own Portunus account. `confirm` must
 * repeat the id. Portunus goes first: if it fails, nothing is deleted and
 * the owner can retry. When Portunus cannot be asked (a locked vault, a
 * non-local backend) and none of the profile's sources can keep sign-ins
 * in Portunus, removal goes on: such a profile has nothing there to remove.
 */
export function removeProfile(id: string, confirm: string): { id: string; deletedDir: string; removedVaultSessions: string[] } {
  if (id === DEFAULT_PROFILE_ID) throw new Error("the owner's own profile cannot be removed");
  if (confirm !== id) throw new Error(`to remove search profile "${id}" and delete its data, confirm with its id`);
  const doc = readRegistry();
  if (!doc.profiles.some((p) => p.id === id)) throw new Error(`search profile "${id}" does not exist`);
  if (activeProfileId() === id) throw new Error(`search profile "${id}" is active in this call; switch to another profile first`);

  const removedVaultSessions = removeVaultEntries(id);
  const dir = profileDataDir(id);
  closeProfileDb(id);
  // A db kept beside GIGRADAR_DB_PATH instead of the profile directory goes too.
  const dbOverride = process.env.GIGRADAR_DB_PATH;
  if (dbOverride && dbOverride !== ":memory:") {
    fs.rmSync(path.join(path.dirname(dbOverride), "profiles", id), { recursive: true, force: true });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  forgetProfileEnv(id);
  forgetProfileMemoryBackends(id);
  writeRegistry({ ...doc, profiles: doc.profiles.filter((p) => p.id !== id) });
  return { id, deletedDir: dir, removedVaultSessions };
}

function removeVaultEntries(id: string): string[] {
  try {
    return removePortunusEntriesForProfile(id);
  } catch (error) {
    if (profileUsesPortunus(id)) throw error;
    return [];
  }
}

/**
 * False only when the profile's config can be read and every source either
 * signs in to nothing or keeps its sign-in outside Portunus by an explicit
 * `sessionBackend`. A signed-in source without that setting may still use
 * Portunus (some sources always do, and the keep-alive looks there), so it
 * counts as using it.
 */
function profileUsesPortunus(id: string): boolean {
  try {
    const sources = runInProfile(id, () => readRawConfig().sources);
    if (!Array.isArray(sources)) return true;
    return sources.some((s: SourceConfig | null) => {
      if (!s || typeof s.id !== "string") return true;
      const backend = s.settings?.sessionBackend;
      if (backend === "local" || backend === "pantheon") return false;
      return backend === "portunus" || getSource(s.id)?.auth !== "none";
    });
  } catch {
    return true;
  }
}

/** The .env path of a profile, for the owner to put that person's own keys in. */
export function profileEnvPath(id: string): string {
  return runInProfile(id, () => getEnvPath());
}
