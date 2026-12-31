import { z } from "zod";
import type { CardeaContext } from "../outreach/history.js";

const text = z.string().trim().min(1);
export const company = z.strictObject({
  opportunityId: text, name: text, domain: z.hostname(), icp: text,
});
export const prospect = z.strictObject({
  opportunityId: text, name: text, role: text,
  email: z.email().optional(), phone: text.optional(), linkedin: z.url().optional(),
}).refine(p => p.email || p.phone || p.linkedin, "Missing contact channel");
export const stakeholderMap = z.array(z.strictObject({
  name: text, role: text, reportsTo: text.optional(),
}));
export const plan = z.strictObject({
  contacts: z.array(prospect).min(1),
  sequence: z.array(z.strictObject({
    channel: z.enum(["phone", "email", "linkedin"]), message: text,
  })).min(1),
});
const stages = {
  call: "contacted", reply: "replied", screened: "qualified", scam: "disqualified",
  booked: "booked", rejected: "disqualified",
} as const;
export const page = z.strictObject({
  cursor: text,
  outcomes: z.array(z.strictObject({
    id: text, batchId: text, kind: z.enum(Object.keys(stages) as [keyof typeof stages]),
    detail: text, occurredAt: z.iso.datetime({ offset: true }),
  })),
});
export type Company = z.infer<typeof company>;
export type Prospect = z.infer<typeof prospect>;
export type Plan = z.infer<typeof plan>;
export type Outcome = z.infer<typeof page>["outcomes"][number];
export type Batch = Plan & { batchId: string; opportunityId: string };
export type ContactContext = { contact: string; history: CardeaContext };
export const pipelineStage = (event: Outcome) => stages[event.kind];

/** A failure whose message is GigRadar's own words, safe to show. Never put a provider's text or a key in it. */
export class FunnelProblem extends Error {}

/** What a run may spend at the provider, in its own unit and prices, read just before the owner is asked. */
export type Cost = { balance: number; steps: string[]; prices: string[] };

export interface FunnelAdapter {
  /** For a provider that charges: read the balance and prices without spending or naming the target. Throws when it cannot. */
  quote?(): Promise<Cost>;
  upsertCompany(target: Company): Promise<void>;
  upsertProspect(contact: Prospect): Promise<void>;
  fetchStakeholderMap(companyDomain: string): Promise<z.infer<typeof stakeholderMap>>;
  generateCallList(approvedTargetIds: string[]): Promise<Plan>;
  syncPipelineStage(target: Company, stage: string, metadata: Outcome): Promise<void>;
}

export interface CommsChannel {
  /** `contexts` holds each contact's history across channels (#671), in the order of `approvedBatch.contacts`. */
  dispatchToCommsChannel(cardeaAgentId: string, approvedBatch: Batch, contexts?: ContactContext[]): Promise<void>;
  pullOutcomes(sinceCursor: string | null): Promise<z.infer<typeof page>>;
}

export class FunnelRegistry {
  private readonly plugins = new Map<string, FunnelAdapter>();

  register(name: string, plugin: FunnelAdapter) {
    if (!name.trim() || this.plugins.has(name)) throw new Error("Invalid or duplicate funnel");
    this.plugins.set(name, plugin);
    return this;
  }

  resolve(name: string) {
    const plugin = this.plugins.get(name);
    if (!plugin) throw new Error("Funnel is not configured");
    return plugin;
  }
}
