// PANT-2020: optional Heimdall multi-lane routing for harness-mode LLM calls.
//
// Standalone gigradar (HEIMDALL_URL unset) never loads anything from here at
// runtime: generateHarnessObject() keeps driving the one local, already
// logged-in `claude` CLI exactly as before.
//
// Inside Pantheon, HEIMDALL_URL points at Heimdall (e.g. http://localhost:4870)
// and each harness call instead:
//
//   1. lists Heimdall's lanes (GET /lanes) and asks which Claude account is
//      active (GET /rotation/claude), giving an ordered candidate list:
//      healthy Claude subscription lanes first (the active one leading), then
//      healthy API-key lanes of the fallback providers (HEIMDALL_FALLBACK_
//      PROVIDERS, default gemini,anthropic,openai);
//   2. resolves each lane's `credential_ref` (an env var name, or a Portunus
//      tag selector through Pantheon's secrets facade, the same two shapes
//      Heimdall's own credential sources accept) only when that lane is tried;
//   3. runs the call on that lane: a Claude Code OAuth token
//      (`sk-ant-oat01-…`) goes into the CLI subprocess as
//      CLAUDE_CODE_OAUTH_TOKEN (Heimdall's probeClaudeSubscriptionLane
//      pattern); any other key runs through the Vercel AI SDK;
//   4. on a cap / quota / 429 / 402, reports the provider's exact words back
//      to Heimdall (PATCH /lanes/:id, signal_source "passive"), asks Heimdall
//      to rotate the provider (POST /rotation/:provider/rotate) and moves to
//      the next lane. Any other failure is not a lane problem and is thrown
//      as-is.
//
// If every lane fails, the thrown error names each lane and the provider's
// own error text, never a bare count. No resolved secret value is ever
// logged, returned, or put into an error message.
import { injectSecret } from "../pantheon/secrets.js";
import type { LlmProvider } from "./env-store.js";

/** The subset of Heimdall's `GET /lanes` entry this module reads. */
export interface HeimdallLane {
  lane_id: string;
  provider: string;
  model?: string;
  status: string;
  credential_ref?: string;
  effective_enabled?: boolean;
  manual_override?: string | null;
  signal_state?: string;
}

export type HeimdallLaneStatus = "up" | "down" | "out_of_credit" | "degraded";

const DEFAULT_TIMEOUT_MS = 5_000;

/** Thin HTTP client for the Heimdall routes this module uses. Never sends a secret. */
export class HeimdallClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private async request(method: string, path: string, body?: unknown): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  async listLanes(): Promise<HeimdallLane[]> {
    const response = await this.request("GET", "/lanes");
    if (!response.ok) throw new Error(`heimdall: GET /lanes returned HTTP ${response.status}`);
    const lanes = (await response.json()) as unknown;
    if (!Array.isArray(lanes)) throw new Error("heimdall: GET /lanes did not return an array");
    return lanes as HeimdallLane[];
  }

  /** The active lane id for a provider, or null when Heimdall has no rotation for it. */
  async activeLane(provider: string): Promise<string | null> {
    const response = await this.request("GET", `/rotation/${encodeURIComponent(provider)}`);
    if (!response.ok) return null;
    const body = (await response.json()) as { active_lane_id?: unknown };
    return typeof body.active_lane_id === "string" ? body.active_lane_id : null;
  }

  /** Asks Heimdall to rotate a provider to its next healthy account. Returns the new active lane id, or null. */
  async rotate(provider: string): Promise<string | null> {
    const response = await this.request("POST", `/rotation/${encodeURIComponent(provider)}/rotate`);
    if (!response.ok) return null;
    const body = (await response.json()) as { active_lane_id?: unknown };
    return typeof body.active_lane_id === "string" ? body.active_lane_id : null;
  }

  /** Passive observation: the lane's new status plus the provider's own error text. */
  async reportLaneStatus(laneId: string, status: HeimdallLaneStatus, error: string): Promise<void> {
    const response = await this.request("PATCH", `/lanes/${encodeURIComponent(laneId)}`, { status, error });
    if (!response.ok) throw new Error(`heimdall: PATCH /lanes/${laneId} returned HTTP ${response.status}`);
  }
}

/** HEIMDALL_URL, trimmed, or undefined when routing through Heimdall is off. */
export function heimdallUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.HEIMDALL_URL?.trim() || undefined;
}

// ---------------------------------------------------------------------------
// Failure classification
// ---------------------------------------------------------------------------

export type LaneFailureKind = "cap" | "rate_limit" | "billing" | "auth";

export interface LaneFailure {
  kind: LaneFailureKind;
  /** What to tell Heimdall about the lane. */
  laneStatus: HeimdallLaneStatus;
}

/**
 * Classifies a provider failure as a lane problem (move on to the next lane)
 * or not (null: the request itself failed, so another lane would fail too).
 * The patterns mirror Heimdall's own parseClaudeCapSignal (weekly / session /
 * 5-hour / per-model limits, "usage limit reached") plus the API-key shapes:
 * HTTP 429, HTTP 402, spend caps and exhausted credit.
 */
export function classifyLaneFailure(message: string, httpStatus?: number | null): LaneFailure | null {
  const text = message.toLowerCase();
  if (httpStatus === 402 || /credit balance|insufficient (?:credit|funds|quota)|billing|payment required|spend(?:ing)? (?:cap|limit)|out of credit/.test(text)) {
    return { kind: "billing", laneStatus: "out_of_credit" };
  }
  if (
    /weekly (?:\w+ )?(?:limit|cap)|session limit|5-hour (?:usage )?limit|usage limit reached|(?:reached|hit) your [\w .-]{0,30}limit|monthly (?:\w+ )?(?:limit|cap)|quota exceeded|resource_exhausted|exceeded your current quota/.test(
      text,
    )
  ) {
    return { kind: "cap", laneStatus: "out_of_credit" };
  }
  if (httpStatus === 429 || /\b429\b|rate[ _-]?limit|too many requests|overloaded/.test(text)) {
    return { kind: "rate_limit", laneStatus: "degraded" };
  }
  if (httpStatus === 401 || httpStatus === 403 || /\b401\b|oauth (?:access )?token (?:is )?(?:invalid|expired)|authentication_failed|failed to authenticate|invalid x-api-key|invalid api key/.test(text)) {
    return { kind: "auth", laneStatus: "down" };
  }
  return null;
}

/** An error from one lane, carrying the provider's exact text and HTTP status when known. */
export class LaneCallError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "LaneCallError";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorStatus(error: unknown): number | null {
  if (error instanceof LaneCallError) return error.httpStatus;
  const e = error as { statusCode?: unknown; status?: unknown } | null;
  const status = e?.statusCode ?? e?.status;
  return typeof status === "number" ? status : null;
}

// ---------------------------------------------------------------------------
// Lane selection
// ---------------------------------------------------------------------------

/** Heimdall's Claude Code subscription provider name. */
export const CLAUDE_SUBSCRIPTION_PROVIDER = "claude";

/** Heimdall provider name → the gigradar API-key provider that can drive it. */
const FALLBACK_PROVIDER_MAP: Record<string, LlmProvider> = {
  gemini: "google",
  google: "google",
  anthropic: "anthropic",
  openai: "openai",
};

const DEFAULT_FALLBACK_PROVIDERS = ["gemini", "anthropic", "openai"];

export function fallbackProviders(env: NodeJS.ProcessEnv = process.env): string[] {
  const spec = env.HEIMDALL_FALLBACK_PROVIDERS?.trim();
  if (spec === undefined || spec === "") return DEFAULT_FALLBACK_PROVIDERS;
  if (spec === "none") return [];
  return spec
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p in FALLBACK_PROVIDER_MAP);
}

/**
 * Whether Heimdall says the lane can take work now. `effective_enabled` folds
 * in manual overrides and the credential being configured; older Heimdalls
 * without it fall back to `status === "up"`. A lane without a credential_ref
 * can't be driven from here at all.
 */
export function isLaneUsable(lane: HeimdallLane): boolean {
  if (!lane.credential_ref) return false;
  if (typeof lane.effective_enabled === "boolean") return lane.effective_enabled;
  return lane.status === "up";
}

/**
 * The ordered list of lanes to try: usable Claude subscription lanes (the one
 * Heimdall's rotation calls active first), then usable lanes of each fallback
 * provider in the configured order.
 */
export function orderCandidateLanes(lanes: HeimdallLane[], activeClaudeLaneId: string | null, fallbackOrder: string[]): HeimdallLane[] {
  const usable = lanes.filter(isLaneUsable);
  const claude = usable.filter((l) => l.provider === CLAUDE_SUBSCRIPTION_PROVIDER);
  claude.sort((a, b) => Number(b.lane_id === activeClaudeLaneId) - Number(a.lane_id === activeClaudeLaneId));
  const fallback = fallbackOrder.flatMap((provider) => usable.filter((l) => l.provider === provider));
  return [...claude, ...fallback];
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Resolves a lane's credential_ref. Heimdall accepts two shapes: an env var
 * name (its env credential source) or a Portunus tag selector (its Pantheon
 * credential source, `provider=…,kind=…`). An env name set in this process
 * wins; anything else goes through Pantheon's secrets facade. Throws without
 * the value on failure.
 */
export async function resolveLaneCredential(credentialRef: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (ENV_NAME.test(credentialRef)) {
    const value = env[credentialRef]?.trim();
    if (value) return value;
  }
  return injectSecret(credentialRef, "VALUE", { env });
}

const SUBSCRIPTION_TOKEN_PREFIX = "sk-ant-oat01-";

export function isClaudeSubscriptionToken(credential: string): boolean {
  return credential.startsWith(SUBSCRIPTION_TOKEN_PREFIX);
}

// ---------------------------------------------------------------------------
// The failover loop
// ---------------------------------------------------------------------------

/** How one lane is run, given its resolved credential. */
export type LaneRunner<T> = (lane: HeimdallLane, credential: string) => Promise<T>;

export interface HeimdallRouteDeps {
  client: HeimdallClient;
  env?: NodeJS.ProcessEnv;
  resolveCredential?: (credentialRef: string) => Promise<string>;
  warn?: (message: string) => void;
}

export class NoHealthyLaneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoHealthyLaneError";
  }
}

/**
 * Tries each candidate lane in order until one succeeds. A lane failure
 * (cap, quota, rate limit, billing, auth, or an unresolvable credential) is
 * reported to Heimdall and the next lane is tried; any other error is thrown
 * immediately with the provider's text intact. Heimdall bookkeeping errors
 * (report / rotate) only warn: they must never hide the real result.
 */
export async function routeThroughHeimdall<T>(run: LaneRunner<T>, deps: HeimdallRouteDeps): Promise<T> {
  const { client } = deps;
  const env = deps.env ?? process.env;
  const resolveCredential = deps.resolveCredential ?? ((ref: string) => resolveLaneCredential(ref, env));
  const warn = deps.warn ?? ((message: string) => console.warn(message));

  let lanes: HeimdallLane[];
  try {
    lanes = await client.listLanes();
  } catch (e) {
    throw new NoHealthyLaneError(`gigradar: HEIMDALL_URL is set but Heimdall's lane list could not be read (${errorText(e)}).`);
  }
  const activeClaude = await client.activeLane(CLAUDE_SUBSCRIPTION_PROVIDER).catch(() => null);
  const candidates = orderCandidateLanes(lanes, activeClaude, fallbackProviders(env));
  if (candidates.length === 0) {
    throw new NoHealthyLaneError(
      `gigradar: Heimdall reports no usable LLM lane (${lanes.length} lane(s) known; none enabled with a credential among claude or the fallback providers ${fallbackProviders(env).join(",") || "(none)"}).`,
    );
  }

  const attempts: string[] = [];
  for (const lane of candidates) {
    let credential: string;
    try {
      credential = await resolveCredential(lane.credential_ref!);
    } catch (e) {
      attempts.push(`${lane.lane_id}: credential unavailable (${errorText(e)})`);
      continue;
    }

    try {
      return await run(lane, credential);
    } catch (e) {
      const message = errorText(e);
      const failure = classifyLaneFailure(message, errorStatus(e));
      if (!failure) throw e;

      attempts.push(`${lane.lane_id}: ${failure.kind} (${message})`);
      await client.reportLaneStatus(lane.lane_id, failure.laneStatus, message).catch((reportError) => {
        warn(`gigradar: could not report ${lane.lane_id} to Heimdall: ${errorText(reportError)}`);
      });
      if (lane.provider === CLAUDE_SUBSCRIPTION_PROVIDER) {
        await client.rotate(lane.provider).catch((rotateError) => {
          warn(`gigradar: Heimdall rotation for ${lane.provider} failed: ${errorText(rotateError)}`);
          return null;
        });
      }
    }
  }

  throw new NoHealthyLaneError(`gigradar: every Heimdall lane failed — ${attempts.join("; ")}`);
}
