/**
 * A stand-in for Cardea (PANT-4785): it sends events and asks for context
 * over the same two addresses the real one will use, with a token. It keeps
 * every answer. The sample events are the contract's own (docs/cardea-events.samples.json).
 */
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { handleCardeaContext, handleCardeaEvent, type CardeaHttpDeps } from "../http.js";
import type { CardeaAnswer, CardeaContextAnswer, CardeaContextRequest, CardeaEventInput } from "../contract.js";

export const sampleEvents = (): CardeaEventInput[] => JSON.parse(readFileSync(new URL("../../../../docs/cardea-events.samples.json", import.meta.url), "utf8")) as CardeaEventInput[];

const TOKEN = "fake-cardea-token";

export interface FakeConfig {
  mustNotSay?: string[];
  needs?: unknown;
  /** More of the raw config, e.g. `urgentAlerts` (PANT-4904). */
  raw?: Record<string, unknown>;
}

export class FakeCardea {
  readonly answers: CardeaAnswer[] = [];
  readonly token: string;
  readonly deps: CardeaHttpDeps;

  constructor(config: FakeConfig, opts: { db: DatabaseSync; token?: string }) {
    this.token = opts.token ?? TOKEN;
    this.deps = {
      db: opts.db,
      readRaw: () => ({ ...config.raw, needs: config.needs, cardea: { inboundToken: "env:FAKE_CARDEA_TOKEN", mustNotSay: config.mustNotSay ?? [] } }),
      readVar: (name) => (name === "FAKE_CARDEA_TOKEN" ? TOKEN : undefined),
    };
  }

  post(path: "events" | "context", body: string): Promise<Response> {
    const request = new Request(`http://gigradar.example/api/cardea/${path}`, { method: "POST", body, headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" } });
    return (path === "events" ? handleCardeaEvent : handleCardeaContext)(request, this.deps);
  }

  async send(event: CardeaEventInput): Promise<CardeaAnswer> {
    const answer = await (await this.post("events", JSON.stringify(event))).json() as CardeaAnswer;
    this.answers.push(answer);
    return answer;
  }

  async ask(request: Omit<CardeaContextRequest, "contractVersion">): Promise<CardeaContextAnswer> {
    return await (await this.post("context", JSON.stringify({ contractVersion: "1", ...request }))).json() as CardeaContextAnswer;
  }
}
