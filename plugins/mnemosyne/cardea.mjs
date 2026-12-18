import { memoryBackend } from "./index.mjs";

// Pass these options to Cardea's createMnemosyneHttpClient for a dedicated
// intake reader. Never proxy arbitrary Cardea calls or forward its credentials.
export function intakeClientOptions(baseUrl, apiKey, timeoutMs = 2000) {
  const spaceId = "gigradar:scam-forensics";
  const root = baseUrl.replace(/\/+$/, "");
  const search = root + "/v1/spaces/" + encodeURIComponent(spaceId) + "/graph/search";
  const reader = memoryBackend.create({ intakeUrl: root, intakeToken: apiKey, timeoutMs });
  return {
    baseUrl: root, apiKey, spaceId, timeoutMs,
    async fetchFn(url, init) {
      if (url !== search || init?.method !== "POST") return new Response(null, { status: 403 });
      const { query, kinds, limit = 10 } = JSON.parse(init.body);
      const kind = "scam-forensics";
      if (kinds && !kinds.includes(kind)) return Response.json({ hits: [] });
      const notes = await reader.search({ kind, text: query, limit: Math.min(limit, 20) });
      const hits = [];
      for (const note of notes) {
        const saved = /saved: ([\dT:.Z-]+)\)$/.exec(note.text)?.[1];
        if (!saved || !Number.isFinite(Date.parse(saved))) continue;
        hits.push({
          score: note.score,
          node: {
            id: spaceId + ":" + note.key, kind, title: "Verified counterparty signal",
            body: note.text, props: { scope: spaceId }, visibility: "private",
            provenance: "external", created_at: saved, updated_at: saved,
          },
        });
      }
      return Response.json({ hits });
    },
  };
}
