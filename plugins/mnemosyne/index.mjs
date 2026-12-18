import { readFileSync } from "node:fs";
import { createHttpMemoryBackend } from "../memory-http/index.mjs";

// The manifest uses the JSON subset of YAML so the standalone app needs no parser.
const { layers } = JSON.parse(readFileSync(new URL("../../mnemosyne.layers.yaml", import.meta.url), "utf8"));

export const memoryBackend = {
  id: "mnemosyne",
  create(settings) {
    const services = new Map();
    for (const name of ["private", "intake", "calendar"]) {
      const url = settings[name + "Url"];
      if (!url) continue;
      const origin = new URL(url).origin;
      if (services.has(origin)) throw new Error("Memory services must have distinct origins");
      services.set(origin, name);
    }

    const clients = new Map();
    function client(kind) {
      if (!Object.hasOwn(layers, kind)) throw new Error("Unknown memory kind");
      const { scope, service } = layers[kind];
      const baseUrl = settings[service + "Url"];
      if (!scope || !baseUrl) throw new Error("Layer has no configured service");
      if (!clients.has(kind)) {
        clients.set(kind, createHttpMemoryBackend({
          baseUrl, scope, strictScope: true,
          nativeKind: layers[kind].write === false ? kind : undefined,
          token: settings[service + "Token"],
          writeToken: settings[service + "WriteToken"],
          timeoutMs: settings.timeoutMs,
          requireVector: settings.requireVector,
        }));
      }
      return clients.get(kind);
    }

    return {
      id: "mnemosyne",
      accepts(kind) {
        return !!kind && Object.hasOwn(layers, kind) && !!layers[kind].scope &&
          !!settings[layers[kind].service + "Url"];
      },
      async status() {
        const active = Object.keys(layers).filter(kind => this.accepts(kind));
        if (!active.length) throw new Error("No layer services configured");
        const statuses = await Promise.all(active.map(kind => client(kind).status()));
        return statuses.find(status => !status.reachable) ?? statuses[0];
      },
      async save(record) {
        const policy = Object.hasOwn(layers, record.kind) && layers[record.kind].write;
        if (!policy || (policy === "verified" && record.fields.verified !== "true") ||
            (policy === "owner-confirmed" && record.fields.confirmationState !== "owner_confirmed")) {
          throw new Error("Layer write denied");
        }
        await client(record.kind).save(record);
      },
      async search(query) {
        if (!query.kind) throw new Error("Scoped recall required");
        const policy = Object.hasOwn(layers, query.kind) && layers[query.kind];
        if (!policy || (policy.purpose && policy.purpose !== query.purpose)) throw new Error("Layer read denied");
        return client(query.kind).search(query);
      },
    };
  },
};
