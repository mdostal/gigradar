/**
 * Practice lessons through Kuebiko and Cardea (PANT-4336).
 *
 * "Practise this" on a handed-over gap or a round's preparation asks
 * Kuebiko for a session on that topic carried by an outside conversation
 * engine (`POST /api/v1/sessions` with `carrier: "external"`), then asks
 * Cardea to hold it (`talk.start` on the receptionist whose model is
 * Kuebiko's carrier). gigradar passes on the topic and nothing else.
 *
 * What gigradar never gets or keeps: answers, grades or progress. The
 * owner's words and the replies pass through `sayInLesson()` on their way
 * between the lesson panel and Cardea; they are not stored, logged or
 * read here, and Kuebiko's end result is discarded unread. A gap is closed
 * only by `accept_learning_event`, after the owner approves Kuebiko's
 * write-back in Kuebiko (docs/suada-signals.md).
 *
 * Every call here is started by the owner pressing a button; nothing runs
 * on a schedule. Kuebiko and Cardea are reached by address (Settings →
 * Plugins), never through shared files, so all three may run on different
 * machines. Each function returns a plain reason instead of throwing, and
 * no reason ever holds the Cardea token.
 */

export type PracticeSetup = {
  kuebikoUrl: string;
  cardeaUrl: string;
  /** Slug of the Cardea receptionist whose model is Kuebiko's carrier. */
  receptionist: string;
  /** Resolved Cardea operator token. Sent as a header only; never returned, logged or put in a reason. */
  token: string;
};

export type LessonStarted = { kuebikoSessionId: string; cardeaSessionId: string; openingLine: string | null };
export type LessonTurn = { replies: string[]; ended: boolean };
export type Outcome<T> = { ok: true; value: T } | { ok: false; reason: string };

type Fetch = typeof fetch;
type Answer = { reached: false } | { reached: true; status: number; body: unknown };

// Starting a teach session may make Kuebiko write and blind-check questions first;
// a graded turn waits up to Kuebiko's own 90 s grading limit.
const START_TIMEOUT_MS = 120_000;
const TURN_TIMEOUT_MS = 120_000;
const END_TIMEOUT_MS = 15_000;

const MAX_TOPIC = 200;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function join(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}${path}`;
}

/** An address without credentials, query or fragment, for a reason shown to the owner. */
function shown(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "(not a valid address)";
  }
}

async function post(fetchFn: Fetch, url: string, body: unknown, timeoutMs: number, headers: Record<string, string> = {}): Promise<Answer> {
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = (await response.text()).slice(0, 262_144);
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // A body that is not JSON is read as having no answer.
    }
    return { reached: true, status: response.status, body: parsed };
  } catch {
    return { reached: false };
  }
}

/** The `{ error: { code, message } }` both services answer with, clipped and without control characters. */
function serviceError(body: unknown): { code: string; message: string } {
  const error = record(record(body).error);
  const clip = (v: unknown) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300) : "");
  return { code: clip(error.code), message: clip(error.message) };
}

function kuebikoRefusal(answer: Answer, kuebikoUrl: string, topic: string): string {
  if (!answer.reached) {
    return `Kuebiko does not answer at ${shown(kuebikoUrl)}. Start it with \`kuebiko start\`, or set its address in Settings → Plugins.`;
  }
  const { code, message } = serviceError(answer.body);
  if (answer.status === 404 && code === "not_found") {
    return `Kuebiko has no concept "${topic}" to teach. Import your gaps into Kuebiko (\`kuebiko import gigradar\`), then try again.`;
  }
  if (code === "carrier_busy") return "Kuebiko is already holding a lesson through Cardea. End that one first.";
  if (code === "no_learner") return "Kuebiko has no learner yet. Set one up in Kuebiko first.";
  if (answer.status === 403) {
    return "Kuebiko refused the call from this machine. On another machine, list GigRadar's host in Kuebiko's KUEBIKO_PROXY_HOSTS.";
  }
  return `Kuebiko did not start the lesson (HTTP ${answer.status}${message ? `: ${message}` : ""}).`;
}

function cardeaRefusal(answer: Answer, cardeaUrl: string): string {
  if (!answer.reached) {
    return `Cardea does not answer at ${shown(cardeaUrl)}. Start it with \`cardea start\`, or set its address in Settings → Plugins.`;
  }
  if (answer.status === 202) return "Cardea is waiting for someone to approve the call. Approve it in Cardea, then try again.";
  const { code, message } = serviceError(answer.body);
  if (answer.status === 401 || code === "unauthorized") {
    return "Cardea did not accept the token practice.cardeaToken names. Make a new operator token with write scope in Cardea.";
  }
  if (answer.status === 403 || code === "forbidden") {
    return "Cardea refused the call. The token needs write scope, and from another machine GigRadar's host must be in Cardea's CARDEA_ALLOWED_HOSTS.";
  }
  if (answer.status === 429 || code === "rate_limited") return "Cardea is turning calls away for a minute. Try again shortly.";
  return `Cardea did not hold the lesson (HTTP ${answer.status}${message ? `: ${message}` : ""}).`;
}

function cardeaOp(setup: PracticeSetup, name: string): string {
  return join(setup.cardeaUrl, `/api/v1/operations/${name}`);
}

function bearer(setup: PracticeSetup): Record<string, string> {
  return { authorization: `Bearer ${setup.token}` };
}

/**
 * Text Cardea marked untrusted in its `{ data, untrusted }` envelope: the
 * entry at `path`, or each `path[i]` in order. Shown to the owner as
 * plain text, never parsed.
 */
function untrustedText(body: unknown, path: string): string[] {
  const entries = record(record(body).untrusted);
  const text = (v: unknown) => record(v).text;
  const single = text(entries[path]);
  if (typeof single === "string") return [single];
  const lines: string[] = [];
  for (let i = 0; typeof text(entries[`${path}[${i}]`]) === "string"; i++) lines.push(text(entries[`${path}[${i}]`]) as string);
  return lines;
}

async function endKuebikoSession(fetchFn: Fetch, kuebikoUrl: string, sessionId: string): Promise<void> {
  // Kuebiko's end answer holds the session's result; it is not read.
  await post(fetchFn, join(kuebikoUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}/end`), {}, END_TIMEOUT_MS);
}

/** Starts a lesson on `topic`: a carried teach session in Kuebiko, held by Cardea. */
export async function startPracticeLesson(setup: PracticeSetup, topic: string, fetchFn: Fetch = fetch): Promise<Outcome<LessonStarted>> {
  const name = topic.trim();
  if (!name || name.length > MAX_TOPIC) return { ok: false, reason: "There is no topic to practise." };

  const session = await post(fetchFn, join(setup.kuebikoUrl, "/api/v1/sessions"),
    { purpose: "teach", concepts: [name], carrier: "external" }, START_TIMEOUT_MS);
  const kuebikoSessionId = session.reached ? record(session.body).sessionId : undefined;
  if (!session.reached || session.status !== 201 || typeof kuebikoSessionId !== "string") {
    return { ok: false, reason: kuebikoRefusal(session, setup.kuebikoUrl, name) };
  }

  const call = await post(fetchFn, cardeaOp(setup, "talk.start"),
    { slug: setup.receptionist, caller_label: "gigradar" }, START_TIMEOUT_MS, bearer(setup));
  const cardeaSessionId = call.reached ? record(record(call.body).data).session_id : undefined;
  if (!call.reached || call.status !== 200 || typeof cardeaSessionId !== "string") {
    // Kuebiko holds one carried session at a time; leave it free for the next try.
    await endKuebikoSession(fetchFn, setup.kuebikoUrl, kuebikoSessionId);
    return { ok: false, reason: cardeaRefusal(call, setup.cardeaUrl) };
  }

  return { ok: true, value: { kuebikoSessionId, cardeaSessionId, openingLine: untrustedText(call.body, "opening_line")[0] ?? null } };
}

/** Passes the owner's words to Cardea and returns the replies. `ended` once Cardea closed the call. */
export async function sayInLesson(setup: PracticeSetup, cardeaSessionId: string, text: string, fetchFn: Fetch = fetch): Promise<Outcome<LessonTurn>> {
  const words = text.trim();
  if (!words) return { ok: false, reason: "Type what you want to say first." };
  const answer = await post(fetchFn, cardeaOp(setup, "talk.say"), { session_id: cardeaSessionId, text: words }, TURN_TIMEOUT_MS, bearer(setup));
  if (!answer.reached || answer.status !== 200) return { ok: false, reason: cardeaRefusal(answer, setup.cardeaUrl) };
  const outcome = record(record(answer.body).data).outcome;
  return { ok: true, value: { replies: untrustedText(answer.body, "replies"), ended: outcome !== null && outcome !== undefined } };
}

/** Ends the lesson in Cardea and in Kuebiko. What either says about how it went is discarded. */
export async function endLesson(setup: PracticeSetup, cardeaSessionId: string, kuebikoSessionId: string, fetchFn: Fetch = fetch): Promise<Outcome<null>> {
  const answer = await post(fetchFn, cardeaOp(setup, "talk.end"), { session_id: cardeaSessionId }, END_TIMEOUT_MS, bearer(setup));
  // Kuebiko ends a carried session itself when its last turn is done; ending it again changes nothing there.
  await endKuebikoSession(fetchFn, setup.kuebikoUrl, kuebikoSessionId);
  // talk.end also answers for a call that already ended, with how it ended.
  if (answer.reached && answer.status === 200) return { ok: true, value: null };
  return { ok: false, reason: cardeaRefusal(answer, setup.cardeaUrl) };
}
