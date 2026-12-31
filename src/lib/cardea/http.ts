/**
 * The HTTP edge of /api/cardea/* (PANT-4785): check Cardea's token, read a
 * bounded JSON body, answer. Refuses everything until `cardea.inboundToken`
 * is set. Runs for the owner's profile, like the Pantheon adapter. An error's
 * detail goes to the server log, never the response.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { readEnvVar } from "../config/env-store.js";
import { readRawConfig } from "../config/save.js";
import { DEFAULT_PROFILE_ID, runInProfile } from "../store/profile-context.js";
import { cardeaContext, cardeaSettingsFrom } from "./context.js";
import { CARDEA_MAX_BODY_BYTES, cardeaContextRequestSchema, contractProblems } from "./contract.js";
import { receiveCardeaEvent } from "./ingest.js";
import { urgentSettingsFrom } from "../urgent/settings.js";

export interface CardeaHttpDeps {
  readRaw?: () => Record<string, unknown>;
  readVar?: (name: string) => string | undefined;
  db?: DatabaseSync;
}

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const digest = (value: string): Buffer => createHash("sha256").update(value).digest();

function expectedToken(raw: Record<string, unknown>, readVar: (name: string) => string | undefined): string | undefined {
  const ref = (raw.cardea as { inboundToken?: unknown } | undefined)?.inboundToken;
  const name = typeof ref === "string" ? /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(ref)?.[1] : undefined;
  return name ? readVar(name) || undefined : undefined;
}

/** The body's text, or undefined once it is over the limit, whatever its content-length said. */
async function boundedText(request: Request): Promise<string | undefined> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > CARDEA_MAX_BODY_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

async function handle(request: Request, deps: CardeaHttpDeps, answer: (body: unknown, raw: Record<string, unknown>) => { body: unknown; status: number }): Promise<Response> {
  return runInProfile(DEFAULT_PROFILE_ID, async () => {
    try {
      const raw = (deps.readRaw ?? readRawConfig)();
      const expected = expectedToken(raw, deps.readVar ?? ((name) => readEnvVar(name) ?? process.env[name]));
      if (!expected) return json({ error: "cardea: not set up here (cardea.inboundToken)" }, 503);
      const presented = /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
      if (!presented || !timingSafeEqual(digest(presented), digest(expected))) return json({ error: "cardea: missing or invalid bearer token" }, 401);
      const text = await boundedText(request);
      if (text === undefined) return json({ error: `cardea: body is over ${CARDEA_MAX_BODY_BYTES} bytes` }, 413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ error: "cardea: body is not valid JSON" }, 400);
      }
      const result = answer(body, raw);
      return json(result.body, result.status);
    } catch (e) {
      console.error(`gigradar cardea: ${new URL(request.url).pathname} failed:`, e instanceof Error ? e.message : "unknown error");
      return json({ error: "cardea: internal error (see the gigradar server log)" }, 500);
    }
  });
}

export function handleCardeaEvent(request: Request, deps: CardeaHttpDeps = {}): Promise<Response> {
  return handle(request, deps, (body, raw) => {
    const answer = receiveCardeaEvent(body, cardeaSettingsFrom(raw), { db: deps.db, urgent: urgentSettingsFrom(raw) });
    return { body: answer, status: answer.receipt === "refused" ? 422 : 200 };
  });
}

export function handleCardeaContext(request: Request, deps: CardeaHttpDeps = {}): Promise<Response> {
  return handle(request, deps, (body, raw) => {
    const parsed = cardeaContextRequestSchema.safeParse(body);
    return parsed.success ? { body: cardeaContext(parsed.data, cardeaSettingsFrom(raw), { db: deps.db }), status: 200 } : { body: { error: `cardea: ${contractProblems(parsed.error)}` }, status: 422 };
  });
}
