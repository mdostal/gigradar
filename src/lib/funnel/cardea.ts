import { page, type CommsChannel } from "./adapter.js";

export function cardea(dispatchUrl: URL, outcomesUrl: URL, token: string, request = fetch): CommsChannel {
  if (!token.trim() || dispatchUrl.protocol !== "https:" || dispatchUrl.origin !== outcomesUrl.origin) {
    throw new Error("Expected authenticated same-origin HTTPS Cardea endpoints");
  }
  async function send(url: URL, init: RequestInit = {}) {
    const response = await request(url, {
      ...init, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, ...init.headers },
    });
    if (!response.ok) throw new Error(`Cardea returned HTTP ${response.status}`);
    return response;
  }
  return {
    async dispatchToCommsChannel(cardeaAgentId, approvedBatch, contexts) {
      await send(dispatchUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": approvedBatch.batchId },
        body: JSON.stringify({ cardeaAgentId, approvedBatch, ...(contexts ? { contexts } : {}) }),
      });
    },
    async pullOutcomes(cursor) {
      const url = new URL(outcomesUrl);
      if (cursor !== null) url.searchParams.set("sinceCursor", cursor);
      return page.parse(await (await send(url)).json());
    },
  };
}
