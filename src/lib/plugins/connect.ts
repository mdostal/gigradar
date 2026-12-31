/**
 * One-click connect to a partner on this computer (PANT-4914), the asking
 * side of Vulcan's contract (docs/connections.md): GigRadar asks, the owner
 * says yes in the partner's own window, and the partner hands over a key once.
 *
 * A connection belongs to the partner's id, not to its address: the port
 * changes with every start, so the address comes from the list of running
 * apps at each call. The key and the poll token travel only in the
 * Authorization header, only to this computer, never past a redirect, and
 * are never logged or put in a message. What a partner answers is checked
 * and its own words are dropped.
 */
import { z } from "zod";
import { readEnvVar } from "../config/env-store.js";
import { activeProfileId } from "../store/profile-context.js";
import { forgetPartnerKey, savePartnerKey } from "./partner-key.js";
import type { LocalApp } from "./local-app.js";
import { safeForKey } from "./mcp-probe.js";

export interface OwnApp { id: string; name: string; version: string | null }
export interface PartnerAsk { scope: string; why: string }

const Connection = z.object({
  key: z.string().min(1).max(4096),
  app: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  /** The id GigRadar asked with. The partner knows it by that one, also if the install's id ever changes. */
  as: z.string().min(1),
});
export type Connection = z.infer<typeof Connection>;

/** The saved connection, or null. One .env value, so the key is never kept without knowing whose it is. */
export function readConnection(variable: string): Connection | null {
  const text = readEnvVar(variable);
  if (!text) return null;
  try {
    return Connection.parse(JSON.parse(Buffer.from(text, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

export function saveConnection(variable: string, connection: Connection) {
  return savePartnerKey(variable, Buffer.from(JSON.stringify(connection)).toString("base64url"));
}

export const forgetConnection = forgetPartnerKey;

const TIMEOUT_MS = 5000;
/** A partner keeps a question open this long, so there is no use in waiting longer. */
export const ASK_MINUTES = 15;

type Reply = { status: number; body: unknown } | null;

async function send(app: LocalApp, path: string, as: string, init: { method: "GET" | "POST"; token?: string; body?: unknown }): Promise<Reply> {
  if (!app.connect || !safeForKey(app.url)) return null;
  try {
    const response = await fetch(new URL(`${app.connect}${path}`, app.url), {
      method: init.method,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "X-App-Id": as,
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    const text = (await response.text()).slice(0, 65_536);
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: the status still says something.
    }
    return { status: response.status, body };
  } catch {
    return null;
  }
}

const errorCode = (reply: Reply) => z.object({ error: z.string() }).safeParse(reply?.body).data?.error;

export type AskAnswer =
  | { outcome: "asked"; askId: string; pollToken: string }
  | { outcome: "unreachable" | "busy" | "paused" | "unknown-app" | "failed" };

export async function askPartner(app: LocalApp, own: OwnApp, asks: PartnerAsk[]): Promise<AskAnswer> {
  const reply = await send(app, "/asks", own.id, { method: "POST", body: { from: own, asks } });
  if (!reply) return { outcome: "unreachable" };
  if (reply.status === 202) {
    const asked = z.object({ ask_id: z.string().regex(/^[\w-]{1,128}$/), poll_token: z.string().min(1).max(4096) }).safeParse(reply.body);
    return asked.success ? { outcome: "asked", askId: asked.data.ask_id, pollToken: asked.data.poll_token } : { outcome: "failed" };
  }
  if (reply.status === 429) return { outcome: "busy" };
  const code = errorCode(reply);
  return { outcome: code === "paused" ? "paused" : code === "code_required" ? "unknown-app" : "failed" };
}

export type CollectAnswer = { outcome: "waiting" } | { outcome: "denied" } | { outcome: "gone" } | { outcome: "failed" } | { outcome: "granted"; key: string };

export async function collectAnswer(app: LocalApp, as: string, askId: string, pollToken: string): Promise<CollectAnswer> {
  const reply = await send(app, `/asks/${askId}`, as, { method: "GET", token: pollToken });
  // A partner that is restarting is asked again until the question runs out.
  if (!reply || reply.status === 429 || reply.status >= 500) return { outcome: "waiting" };
  if (reply.status !== 200) return { outcome: "gone" };
  const answer = z.object({ status: z.enum(["pending", "denied", "granted"]), key: z.string().min(1).max(4096).optional() }).safeParse(reply.body).data;
  if (!answer) return { outcome: "failed" };
  if (answer.status === "pending") return { outcome: "waiting" };
  if (answer.status === "denied") return { outcome: "denied" };
  // The key is handed over once; without one it was already collected.
  return answer.key ? { outcome: "granted", key: answer.key } : { outcome: "gone" };
}

export type ConnectionCheck =
  | { outcome: "connected"; scopes: string[] }
  | { outcome: "ended" }
  | { outcome: "paused" }
  | { outcome: "unreachable" }
  | { outcome: "failed"; status?: number };

export async function checkConnection(app: LocalApp, connection: Connection): Promise<ConnectionCheck> {
  const reply = await send(app, "/check", connection.as, { method: "GET", token: connection.key });
  if (!reply) return { outcome: "unreachable" };
  if (reply.status === 401) return { outcome: "ended" };
  if (errorCode(reply) === "paused") return { outcome: "paused" };
  const checked = reply.status === 200 ? z.object({ scopes: z.array(z.string()), paused: z.boolean().optional() }).safeParse(reply.body).data : undefined;
  if (!checked) return { outcome: "failed", status: reply.status };
  return checked.paused ? { outcome: "paused" } : { outcome: "connected", scopes: checked.scopes };
}

/** Ends the connection on the partner's side. True when the partner has none left. */
export async function endConnection(app: LocalApp, connection: Connection): Promise<boolean> {
  const reply = await send(app, "/end", connection.as, { method: "POST", token: connection.key, body: {} });
  return reply !== null && (reply.status < 300 || reply.status === 401);
}

/** A question waiting for the owner's yes. It lives in this process only: after a restart the owner presses Connect again. */
export interface OpenAsk {
  app: { id: string; name: string };
  as: string;
  askId: string;
  pollToken: string;
  until: number;
  /** Set while an answer is being fetched, so two open windows do not both take the one-time key. */
  fetching?: Promise<unknown>;
}

// On globalThis: Next.js may load this module more than once in a process.
const KEY = Symbol.for("gigradar.partner-asks");
const store = globalThis as unknown as Record<symbol, Map<string, OpenAsk> | undefined>;
const open = (store[KEY] ??= new Map());
const slot = (pluginId: string) => `${activeProfileId()}\n${pluginId}`;

export function openAsk(pluginId: string): OpenAsk | null {
  const ask = open.get(slot(pluginId));
  if (ask && ask.until <= Date.now()) {
    open.delete(slot(pluginId));
    return null;
  }
  return ask ?? null;
}

export function keepAsk(pluginId: string, ask: OpenAsk): void {
  open.set(slot(pluginId), ask);
}

/** Forgets the question, unless a newer one took its place. */
export function dropAsk(pluginId: string, ask?: OpenAsk): void {
  if (!ask || open.get(slot(pluginId)) === ask) open.delete(slot(pluginId));
}
