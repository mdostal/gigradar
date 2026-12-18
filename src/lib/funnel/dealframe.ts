import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { FunnelRegistry, plan, stakeholderMap, type FunnelAdapter } from "./adapter.js";

export const endpoint = "https://api.dealframe.ai/functions/v1/mcp-server";
const name = z.string().trim().min(1);
export const toolNames = z.strictObject({
  upsertCompany: name, upsertProspect: name, fetchStakeholderMap: name,
  generateCallList: name, syncPipelineStage: name,
});

export function dealframe(client: Pick<Client, "callTool">, names: z.infer<typeof toolNames>): FunnelAdapter {
  const tools = toolNames.parse(names);
  async function call(operation: keyof FunnelAdapter, args: Record<string, unknown>) {
    const result = await client.callTool({ name: tools[operation], arguments: args });
    if (result.isError) throw new Error(`DealFrame rejected ${operation}`);
    if (result.structuredContent) return result.structuredContent;
    const block = z.array(z.object({ type: z.literal("text"), text: z.string() })).length(1).parse(result.content);
    return JSON.parse(block[0]!.text) as unknown;
  }
  const ack = z.object({ ok: z.literal(true) });
  return {
    async upsertCompany(company) {
      ack.parse(await call("upsertCompany", { company }));
    },
    async upsertProspect(contact) {
      ack.parse(await call("upsertProspect", { contact }));
    },
    async fetchStakeholderMap(companyDomain) {
      return z.object({ stakeholders: stakeholderMap }).parse(await call("fetchStakeholderMap", { companyDomain })).stakeholders;
    },
    async generateCallList(approvedTargetIds) {
      return plan.parse(await call("generateCallList", { approvedTargetIds }));
    },
    async syncPipelineStage(opportunityId, stage, metadata) {
      ack.parse(await call("syncPipelineStage", { opportunityId, stage, metadata }));
    },
  };
}

export function defaultRegistry(...args: Parameters<typeof dealframe>) {
  return new FunnelRegistry().register("dealframe", dealframe(...args));
}
