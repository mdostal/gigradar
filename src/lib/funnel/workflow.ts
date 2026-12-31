import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { assessReply, cardeaContext, type PersonHistory, type ReplyAssessment } from "../outreach/history.js";
import { funnelLedger } from "../store/funnel.js";
import { company, page, pipelineStage, plan, stakeholderMap,
  type Batch, type CommsChannel, type Company, type ContactContext, type Cost, type FunnelRegistry, type Prospect } from "./adapter.js";

type Review = {
  /** `cost` is what the run may spend at a CRM that charges. */
  action: "enrich"; target: Company; cost?: Cost;
} | {
  action: "dispatch"; agent: string; batch: Batch; stakeholders: ReturnType<typeof stakeholderMap.parse>;
  /** Each contact's history across channels, when it was read, and the contacts left out because of it. */
  contexts?: ContactContext[]; skipped?: Skipped;
} | {
  /** Nobody on the list should be written to now. Shown so the owner knows why; nothing is sent whatever the answer. */
  action: "skip"; agent: string; opportunityId: string; skipped: Skipped;
};
type Skipped = Array<{ contact: string; assessment: ReplyAssessment }>;
export type Approve = (review: Review) => Promise<boolean>;

/** Reads one contact's history on every channel (#671). Given, it is read before the dispatch is reviewed and goes to Cardea with it. */
export type HistoryOf = (contact: Prospect) => Promise<PersonHistory>;

export function outreach(db: DatabaseSync, registry: FunnelRegistry, plugin: string, channel: CommsChannel, historyOf?: HistoryOf) {
  const crm = registry.resolve(plugin);
  const ledger = funnelLedger(db, plugin);
  return {
    async run(input: Company, agent: string, approve: Approve) {
      const target = company.parse(input);
      if (!agent.trim()) throw new Error("Cardea agent required");
      const cost = await crm.quote?.();
      if (await approve({ action: "enrich", target: structuredClone(target), ...(cost ? { cost } : {}) }) !== true) return null;

      const batchId = randomUUID();
      const { opportunityId, domain } = target;
      ledger.approveTarget(batchId, target);
      await crm.upsertCompany(structuredClone(target));
      const stakeholders = stakeholderMap.parse(await crm.fetchStakeholderMap(domain));
      const draft = plan.parse(await crm.generateCallList([opportunityId]));
      for (const contact of draft.contacts) {
        if (contact.opportunityId !== opportunityId || draft.sequence.some(step => !contact[step.channel])) {
          throw new Error("Unapproved opportunity or missing channel");
        }
      }
      let contexts: ContactContext[] | undefined;
      const skipped: Skipped = [];
      if (historyOf) {
        // Nobody is written to whose last message is still unanswered, or who needs no reply.
        contexts = [];
        const keep: Prospect[] = [];
        for (const contact of draft.contacts) {
          const history = await historyOf(structuredClone(contact));
          const assessment = assessReply(history);
          if (assessment.verdict !== "reply") skipped.push({ contact: contact.name, assessment });
          else {
            keep.push(contact);
            contexts.push({ contact: contact.name, history: cardeaContext(history, assessment) });
          }
        }
        if (keep.length === 0) {
          await approve({ action: "skip", agent, opportunityId, skipped: structuredClone(skipped) });
          return null;
        }
        draft.contacts = keep;
      }
      const batch = { batchId, opportunityId, ...draft };
      const review = { action: "dispatch" as const, agent, batch: structuredClone(batch), stakeholders, ...(contexts ? { contexts: structuredClone(contexts), skipped } : {}) };
      if (await approve(review) !== true) return null;

      ledger.approveDispatch(agent, batch);
      for (const contact of batch.contacts) await crm.upsertProspect(structuredClone(contact));
      await channel.dispatchToCommsChannel(agent, batch, contexts);
      ledger.sent(batchId);
      return batchId;
    },

    async sync() {
      const previous = ledger.cursor();
      const { outcomes, cursor } = page.parse(await channel.pullOutcomes(previous));
      let synced = 0;
      for (const event of outcomes) {
        const stage = pipelineStage(event);
        const target = ledger.record(event, stage);
        if (target === null) continue;
        await crm.syncPipelineStage(target, stage, structuredClone(event));
        ledger.synced(event);
        synced++;
      }
      ledger.advance(previous, cursor);
      return synced;
    },
  };
}
