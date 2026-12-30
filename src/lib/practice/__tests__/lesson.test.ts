// A lesson started in gigradar, run to its end through a stand-in Kuebiko
// and Cardea with made-up data, and a plain reason for each one being away
// (PANT-4336). No network: every request goes to the fake below.
import { describe, expect, it } from "vitest";
import { endLesson, sayInLesson, startPracticeLesson, type PracticeSetup } from "../lesson.js";

const TOKEN = "made-up-cardea-token-7f3a";
const setup: PracticeSetup = {
  kuebikoUrl: "http://kuebiko.test:8762",
  cardeaUrl: "http://cardea.test:8752",
  receptionist: "practice-desk",
  token: TOKEN,
};

type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Kuebiko holding one carried teach session (two questions) and Cardea
 * relaying it, as docs/cardea.md in Kuebiko describes. Kuebiko is asked by
 * concept name, the change PANT-4336 names for Kuebiko.
 */
function fakeServices(opts: { kuebiko?: "away" | Response; cardea?: "away" | Response } = {}) {
  const calls: Call[] = [];
  let turnsLeft = 2;
  let kuebikoOpen = false;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    if (url.startsWith(setup.kuebikoUrl)) {
      if (opts.kuebiko === "away") throw new TypeError("fetch failed");
      if (opts.kuebiko) return opts.kuebiko;
      if (url.endsWith("/api/v1/sessions")) {
        if (kuebikoOpen) return json(409, { error: { code: "carrier_busy", message: "Another session is already carried by a conversation engine." } });
        kuebikoOpen = true;
        return json(201, { sessionId: "kb-session-1", turn: { kind: "carried" }, carrier: "external" });
      }
      if (url.endsWith("/end")) {
        kuebikoOpen = false;
        return json(200, { result: { grades: [4, 3] } });
      }
    }
    if (url.startsWith(setup.cardeaUrl)) {
      if (opts.cardea === "away") throw new TypeError("fetch failed");
      if (opts.cardea) return opts.cardea;
      if (init?.headers && new Headers(init.headers).get("authorization") !== `Bearer ${TOKEN}`) {
        return json(401, { error: { code: "unauthorized", message: "unauthorized" } });
      }
      if (url.endsWith("/talk.start")) {
        return json(200, { data: { session_id: "talk-1" }, untrusted: { opening_line: { text: "First, what does a consumer group share?", source: "assistant", truncated: false } } });
      }
      if (url.endsWith("/talk.say")) {
        turnsLeft -= 1;
        if (turnsLeft === 0) kuebikoOpen = false;
        return json(200, {
          data: { session_id: "talk-1", outcome: turnsLeft === 0 ? { kind: "ended", why: "completed" } : null },
          untrusted: turnsLeft === 0
            ? { "replies[0]": { text: "That is the lesson. Well done.", source: "assistant", truncated: false } }
            : { "replies[0]": { text: "Right.", source: "assistant", truncated: false }, "replies[1]": { text: "Next: who owns a partition?", source: "assistant", truncated: false } },
        });
      }
      if (url.endsWith("/talk.end")) return json(200, { data: { session_id: "talk-1", outcome: { kind: "ended", why: "hung up" } }, untrusted: {} });
    }
    return json(404, { error: { code: "not_found", message: "no route" } });
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe("practice lesson through Kuebiko and Cardea (PANT-4336)", () => {
  it("runs one lesson from start to its end, passing on only the topic", async () => {
    const { fetchFn, calls } = fakeServices();
    const started = await startPracticeLesson(setup, "  Kafka consumer groups ", fetchFn);
    expect(started).toEqual({ ok: true, value: { kuebikoSessionId: "kb-session-1", cardeaSessionId: "talk-1", openingLine: "First, what does a consumer group share?" } });

    const first = await sayInLesson(setup, "talk-1", "The topic's partitions.", fetchFn);
    expect(first).toEqual({ ok: true, value: { replies: ["Right.", "Next: who owns a partition?"], ended: false } });
    const last = await sayInLesson(setup, "talk-1", "One consumer per partition.", fetchFn);
    expect(last).toEqual({ ok: true, value: { replies: ["That is the lesson. Well done."], ended: true } });

    // Kuebiko got the topic and the carrier, nothing else; Cardea got the slug.
    expect(calls[0]).toMatchObject({ url: "http://kuebiko.test:8762/api/v1/sessions", body: { purpose: "teach", concepts: ["Kafka consumer groups"], carrier: "external" } });
    expect(Object.keys(calls[0]!.body).sort()).toEqual(["carrier", "concepts", "purpose"]);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[1]).toMatchObject({ url: "http://cardea.test:8752/api/v1/operations/talk.start", body: { slug: "practice-desk" } });
    // gigradar never asked Kuebiko for answers, grades or progress.
    expect(calls.filter((c) => c.url.startsWith(setup.kuebikoUrl)).map((c) => c.url)).toEqual(["http://kuebiko.test:8762/api/v1/sessions"]);
  });

  it("ends a lesson the owner stops, in Cardea and in Kuebiko, and discards how it went", async () => {
    const { fetchFn, calls } = fakeServices();
    await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    expect(await endLesson(setup, "talk-1", "kb-session-1", fetchFn)).toEqual({ ok: true, value: null });
    expect(calls.slice(-2).map((c) => c.url)).toEqual([
      "http://cardea.test:8752/api/v1/operations/talk.end",
      "http://kuebiko.test:8762/api/v1/sessions/kb-session-1/end",
    ]);
    // Kuebiko is free again for the next lesson.
    expect(await startPracticeLesson(setup, "Kafka consumer groups", fetchFn)).toMatchObject({ ok: true });
  });

  it("says plainly when Kuebiko is away, and does not call Cardea", async () => {
    const { fetchFn, calls } = fakeServices({ kuebiko: "away" });
    const result = await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    expect(result).toEqual({ ok: false, reason: "Kuebiko does not answer at http://kuebiko.test:8762. Start it with `kuebiko start`, or set its address in Settings → Plugins." });
    expect(calls.some((c) => c.url.startsWith(setup.cardeaUrl))).toBe(false);
  });

  it("says plainly when Cardea is away, and frees Kuebiko's carried session", async () => {
    const { fetchFn, calls } = fakeServices({ cardea: "away" });
    const result = await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    expect(result).toEqual({ ok: false, reason: "Cardea does not answer at http://cardea.test:8752. Start it with `cardea start`, or set its address in Settings → Plugins." });
    expect(calls.at(-1)?.url).toBe("http://kuebiko.test:8762/api/v1/sessions/kb-session-1/end");
  });

  it.each([
    ["an unknown concept", json(404, { error: { code: "not_found", message: "concept not found" } }), 'Kuebiko has no concept "Kafka consumer groups" to teach.'],
    ["a lesson already carried", json(409, { error: { code: "carrier_busy", message: "busy" } }), "Kuebiko is already holding a lesson through Cardea. End that one first."],
    ["no learner", json(409, { error: { code: "no_learner", message: "x" } }), "Kuebiko has no learner yet."],
    ["a host it does not serve", json(403, { error: { code: "forbidden", message: "x" } }), "KUEBIKO_PROXY_HOSTS"],
  ])("gives Kuebiko's refusal plainly: %s", async (_label, response, expected) => {
    const { fetchFn } = fakeServices({ kuebiko: response });
    const result = await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(expected);
  });

  it.each([
    ["a token it does not accept", json(401, { error: { code: "unauthorized", message: "unauthorized" } }), "did not accept the token"],
    ["a token without write scope", json(403, { error: { code: "forbidden", message: "forbidden" } }), "write scope"],
    ["an unknown receptionist", json(400, { error: { code: "invalid_input", message: "No receptionist called practice-desk." } }), "No receptionist called practice-desk."],
    ["a call waiting for approval", json(202, { approval: { id: "a1" } }), "waiting for someone to approve"],
  ])("gives Cardea's refusal plainly and never the token: %s", async (_label, response, expected) => {
    const { fetchFn } = fakeServices({ cardea: response });
    const result = await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toContain(expected);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("keeps the token in the Authorization header of Cardea calls only", async () => {
    const { fetchFn, calls } = fakeServices();
    await startPracticeLesson(setup, "Kafka consumer groups", fetchFn);
    await sayInLesson(setup, "talk-1", "An answer.", fetchFn);
    for (const call of calls) {
      expect(JSON.stringify(call.body)).not.toContain(TOKEN);
      expect(call.headers.authorization === `Bearer ${TOKEN}`).toBe(call.url.startsWith(setup.cardeaUrl));
    }
  });

  it("refuses an empty topic or empty words without calling anyone", async () => {
    const { fetchFn, calls } = fakeServices();
    expect(await startPracticeLesson(setup, "   ", fetchFn)).toMatchObject({ ok: false });
    expect(await sayInLesson(setup, "talk-1", " ", fetchFn)).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
  });
});
