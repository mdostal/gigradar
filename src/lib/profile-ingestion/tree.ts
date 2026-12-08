import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { CorpusSourceInput, CorpusSourceKind } from "../store/corpus-sources.js";

export const profileClaimSchema = z.object({
  kind: z.enum(["person", "employer", "role", "client", "project", "skill"]),
  name: z.string().trim().min(1),
  employer: z.string().trim().min(1).nullable(),
  start: z.string().trim().min(1).nullable(),
  end: z.string().trim().min(1).nullable(),
  passage: z.string().min(1),
});

export const profileExtractionSchema = z.object({ claims: z.array(profileClaimSchema) });
export type ProfileClaim = z.infer<typeof profileClaimSchema>;
export type Evidence = { source: string; passage: string; offset: number; documentHash?: string };
/** An owner rule (overrides.ts) that changed a node. */
export type ProfileOverride = { topic: string; statement: string };
export type ProfileDates = { start: string | null; end: string | null; evidence: Evidence[]; override?: string };
export type ProfileNode = {
  kind: ProfileClaim["kind"];
  name: string;
  evidence: Evidence[];
  children: ProfileNode[];
  /** More than one entry means the sources disagree. An entry with `override` is the owner's and is the only one. */
  dates: ProfileDates[];
  /** What the sources said before an owner rule set the dates. */
  supersededDates?: ProfileDates[];
  overrides?: ProfileOverride[];
};
export type ProfileTree = { people: ProfileNode[]; employers: ProfileNode[]; other: ProfileNode[] };
/** `load` returns null for a source that holds nothing to extract (a sitemap). */
export type ProfileDocument = {
  source: string;
  load: () => Promise<string | { text: string; documentHash: string } | null>;
  extract?: (text: string) => Promise<ProfileClaim[]>;
  /** Registry kind (corpus-sources.ts); defaults to "document". */
  kind?: CorpusSourceKind;
  /** The file's modified time, when it is a file. */
  modifiedAt?: string;
};
/** What one run made of one document: the source registry row (layer 1). */
export type ProfileSourceRecord = CorpusSourceInput;

const normalize = (name: string) => name.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ") ?? name;
const LEGAL_SUFFIX = /(?: (?:inc|incorporated|llc|llp|ltd|limited|corp|corporation|co|company|plc|gmbh|ag|sa|bv|pty))+$/;

/** The key two spellings of one name share. An employer also loses its legal suffix, so "Northwind Ltd." is "Northwind". */
export function profileNameKey(kind: ProfileNode["kind"], name: string): string {
  const key = normalize(name);
  return kind === "employer" ? key.replace(LEGAL_SUFFIX, "") || key : key;
}

export async function writeProfileJson(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  await rename(temp, path);
}

export function addEvidence(list: Evidence[], evidence: Evidence) {
  if (!list.some((item) => item.source === evidence.source && item.offset === evidence.offset && item.passage === evidence.passage)) {
    list.push(evidence);
  }
}

function addNode(nodes: ProfileNode[], kind: ProfileNode["kind"], name: string, evidence: Evidence) {
  const key = profileNameKey(kind, name);
  let node = nodes.find((item) => item.kind === kind && profileNameKey(kind, item.name) === key);
  if (!node) {
    node = { kind, name, evidence: [], children: [], dates: [] };
    nodes.push(node);
  }
  addEvidence(node.evidence, evidence);
  return node;
}

function addClaim(tree: ProfileTree, claim: ProfileClaim, evidence: Evidence, aliases: ReadonlyMap<string, string>) {
  let nodes = tree.other;
  let name = claim.name;
  if (claim.kind === "person") nodes = tree.people;
  if (claim.kind === "employer") {
    nodes = tree.employers;
    name = aliases.get(profileNameKey("employer", name)) ?? name;
  } else if (claim.employer) {
    const employer = aliases.get(profileNameKey("employer", claim.employer)) ?? claim.employer;
    nodes = addNode(tree.employers, "employer", employer, evidence).children;
  }
  const node = addNode(nodes, claim.kind, name, evidence);
  if (claim.start === null && claim.end === null) return;
  let dates = node.dates.find((entry) => entry.start === claim.start && entry.end === claim.end);
  if (!dates) {
    dates = { start: claim.start, end: claim.end, evidence: [] };
    node.dates.push(dates);
  }
  addEvidence(dates.evidence, evidence);
}

/**
 * One line saying why a document failed, safe to print: the error's message
 * with anything that looks like a credential masked, capped at 300 chars.
 * A provider refusal (usage cap, rate limit, bad key) keeps its wording so
 * the owner sees "usage limit reached", not just "extract failed".
 */
export function failureReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "Unknown error";
  const masked = raw
    .replace(/\b(sk|pk|rk|key|token)[-_][A-Za-z0-9_-]{8,}/gi, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return (masked || "Unknown error").slice(0, 300);
}

/**
 * Reads each document, extracts its claims and builds the career tree.
 * `extract` is the model pass for documents without their own structured
 * `extract`; its result is cached by content hash, so an unchanged
 * document never costs a second call. `deterministic` (when given) runs
 * first on those same documents and its claims are always kept: when the
 * model pass fails, the document is recorded as `partial` with the
 * failure's reason instead of losing everything.
 */
export async function ingestProfileDocuments(
  documents: Iterable<ProfileDocument> | AsyncIterable<ProfileDocument>,
  cacheDir: string,
  extract: (text: string) => Promise<ProfileClaim[]>,
  employerAliases: Record<string, string> = {},
  options: { deterministic?: (text: string) => ProfileClaim[] } = {},
) {
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const tree: ProfileTree = { people: [], employers: [], other: [] };
  const aliases = new Map(Object.entries(employerAliases).map(([key, value]) => [profileNameKey("employer", key), value]));
  // PANT-2020: each failure keeps its error text (e.g. a Claude weekly cap or
  // a provider 429) so the caller can say why, not just how many failed.
  const failures: Array<{ source: string; stage: "read" | "extract"; reason: string }> = [];
  const sources: ProfileSourceRecord[] = [];
  let cacheHits = 0;
  for await (const document of documents) {
    let stage: "read" | "extract" = "read";
    const record: ProfileSourceRecord = { source: document.source, kind: document.kind ?? "document", status: "ingested", modifiedAt: document.modifiedAt ?? null, claims: 0 };
    let kept: ProfileClaim[] = [];
    let text = "";
    let documentHash: string | undefined;
    const addAll = (claims: ProfileClaim[]) => {
      for (const claim of claims) {
        const offset = text.indexOf(claim.passage);
        if (offset < 0) continue;
        addClaim(tree, claim, { source: document.source, passage: claim.passage, offset, documentHash }, aliases);
        record.claims = (record.claims ?? 0) + 1;
      }
    };
    try {
      const loaded = await document.load();
      if (loaded === null) {
        sources.push({ ...record, status: "skipped" });
        continue;
      }
      text = typeof loaded === "string" ? loaded : loaded.text;
      documentHash = typeof loaded === "string" ? undefined : loaded.documentHash;
      if (!text.trim()) throw new Error("Empty document");
      record.contentHash = documentHash ?? createHash("sha256").update(text).digest("hex");
      stage = "extract";
      if (!document.extract && options.deterministic) kept = options.deterministic(text).filter((claim) => text.includes(claim.passage));
      const hash = createHash("sha256").update("profile-v1\0").update(document.extract ? "structured\0" : "model\0").update(text).digest("hex");
      const cachePath = join(cacheDir, hash + ".json");
      let claims: ProfileClaim[] | undefined;
      try {
        claims = profileExtractionSchema.parse(JSON.parse(await readFile(cachePath, "utf8"))).claims;
        cacheHits++;
        record.status = "cached";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
      }
      if (!claims) {
        claims = profileExtractionSchema.parse({ claims: await (document.extract ?? extract)(text) }).claims;
        if (claims.some((claim) => !text.includes(claim.passage))) throw new Error("Extraction returned an unsupported passage");
        await writeProfileJson(cachePath, { claims });
      }
      addAll([...kept, ...claims]);
      sources.push(record);
    } catch (error) {
      const reason = failureReason(error);
      failures.push({ source: document.source, stage, reason });
      addAll(kept);
      sources.push({ ...record, status: kept.length && record.claims ? "partial" : "failed", reason: `${stage}: ${reason}` });
    }
  }
  return { tree, failures, cacheHits, sources };
}
