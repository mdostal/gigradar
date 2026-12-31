/** What was agreed on the last call about each job, as Cardea reported it (PANT-4785). */
import type { DatabaseSync } from "node:sqlite";
import { listCardeaEvents } from "../store/cardea-events.js";
import type { CardeaFacts } from "./apply.js";

export interface AgreedNext {
  text: string;
  /** When it was agreed. */
  at: string;
  by: "operator" | "them" | null;
  dueAt: string | null;
  sourceUrl: string | null;
}

/** By job. A later call replaces it, with or without a step of its own; so does a later booking, which is that step done. */
export function agreedNextByGig(opts: { db?: DatabaseSync; gigKey?: string } = {}): Map<string, AgreedNext> {
  const agreed = new Map<string, AgreedNext>();
  for (const event of listCardeaEvents({ types: ["call.completed", "booking.made"], ...(opts.gigKey ? { gigKey: opts.gigKey } : {}) }, opts)) {
    if (!event.gigKey || event.status !== "applied") continue;
    const step = (event.facts as CardeaFacts).call?.nextStep;
    if (step) agreed.set(event.gigKey, { text: step.text, at: event.occurredAt, by: step.by ?? null, dueAt: step.dueAt ?? null, sourceUrl: event.sourceUrl });
    else agreed.delete(event.gigKey);
  }
  return agreed;
}
