import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { funnelLedger } from "../store/funnel.js";
import { company, page, pipelineStage, plan, stakeholderMap,
  type Batch, type CommsChannel, type Company, type FunnelRegistry } from "./adapter.js";

type Review = { action: "enrich"; target: Company } | {
  action: "dispatch"; agent: string; batch: Batch; stakeholders: ReturnType<typeof stakeholderMap.parse>;
};
export type Approve = (review: Review) => Promise<boolean>;

export function outreach(db: DatabaseSync, registry: FunnelRegistry, plugin: string, channel: CommsChannel) {
  const crm = registry.resolve(plugin);
  const ledger = funnelLedger(db, plugin);
  return {
    async run(input: Company, agent: string, approve: Approve) {
      const target = company.parse(input);
      if (!agent.trim()) throw new Error("Cardea agent required");
      if (await approve({ action: "enrich", target: structuredClone(target) }) !== true) return null;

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
      const batch = { batchId, opportunityId, ...draft };
      if (await approve({ action: "dispatch", agent, batch: structuredClone(batch), stakeholders }) !== true) return null;

      ledger.approveDispatch(agent, batch);
      for (const contact of batch.contacts) await crm.upsertProspect(structuredClone(contact));
      await channel.dispatchToCommsChannel(agent, batch);
      ledger.sent(batchId);
      return batchId;
    },

    async sync() {
      const previous = ledger.cursor();
      const { outcomes, cursor } = page.parse(await channel.pullOutcomes(previous));
      let synced = 0;
      for (const event of outcomes) {
        const stage = pipelineStage(event);
        const opportunity = ledger.record(event, stage);
        if (opportunity === null) continue;
        await crm.syncPipelineStage(opportunity, stage, structuredClone(event));
        ledger.synced(event);
        synced++;
      }
      ledger.advance(previous, cursor);
      return synced;
    },
  };
}
