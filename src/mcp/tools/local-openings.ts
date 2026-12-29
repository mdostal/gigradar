// Local openings (PANT-3982): the "check this" list of local leads with no
// listing page of their own, and the owner-tab adapter that reads a local
// employer page the owner opened in their own browser.
//
// Secret boundary: read_local_openings_page runs the real gate/tier/store
// pipeline, so it calls loadConfig() like import_source_snapshot. It returns
// counts, gig keys and lead reasons, never a config value. The lead tools
// touch only the local_leads table.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { resolveLlmCredential } from "../../lib/config/env-store.js";
import { loadConfig } from "../../lib/config/load.js";
import { LOCAL_OPENING_ADAPTERS } from "../../lib/local-openings/adapters.js";
import { LOCAL_CATEGORIES } from "../../lib/local-openings/how-to-apply.js";
import { importOwnerTabPage } from "../../lib/local-openings/owner-tab.js";
import { registerAllSources } from "../../lib/sources/register-all.js";
import { dismissLocalLead, listLocalLeads } from "../../lib/store/local-leads.js";
import { DEFAULT_LIST_LIMIT, listCursorSchema, listLimitSchema, paginateList, READ_ONLY, runTool, WRITE_IDEMPOTENT } from "../tool-kit.js";

export function registerLocalOpeningsTools(server: McpServer): void {
  server.registerTool("list_local_leads", {
    title: "List local leads to check",
    description: `The "check this" list: local openings gigradar saw but could not turn into gigs, because the posting had no listing page of its own, robots.txt closed the page to gigradar, or the page published no posting data. Each lead has the page URL and the reason. Also returns the local-openings adapters with the terms each one follows. Returns { leads, total, nextCursor, adapters } (up to ${DEFAULT_LIST_LIMIT} per page by default).`,
    inputSchema: {
      include_dismissed: z.boolean().optional(),
      limit: listLimitSchema,
      cursor: listCursorSchema,
    },
    annotations: READ_ONLY,
  }, (args) => runTool(() => {
    const page = paginateList(listLocalLeads({ includeDismissed: args.include_dismissed, limit: 1000 }), { limit: args.limit, cursor: args.cursor });
    return { leads: page.items, total: page.total, nextCursor: page.nextCursor, adapters: LOCAL_OPENING_ADAPTERS };
  }));

  server.registerTool("dismiss_local_lead", {
    title: "Mark a local lead checked",
    description: "Take a lead off the \"check this\" list once the owner has looked at it. Seeing the same lead again later keeps it dismissed.",
    inputSchema: { id: z.number().int().positive() },
    annotations: WRITE_IDEMPOTENT,
  }, ({ id }) => runTool(() => {
    if (!dismissLocalLead(id)) throw new Error(`No local lead ${id}.`);
    return { id, dismissed: true };
  }));

  server.registerTool("read_local_openings_page", {
    title: "Read a local employer page from your own tab",
    description: "The owner-tab adapter: hand over the HTML of a local employer's careers page the owner opened in their own browser (for a page robots.txt closes to gigradar, or one behind their sign-in). gigradar makes no request. Openings with a listing page of their own run through the normal match, tier and store steps as local-openings gigs, with how-to-apply actions only where the page gives the evidence; the rest land on the \"check this\" list (list_local_leads). url is the page's address as the browser showed it.",
    inputSchema: {
      url: z.string().url(),
      html: z.string().min(1).max(20_000_000),
      category: z.enum(LOCAL_CATEGORIES).optional(),
      askFor: z.string().trim().min(1).max(120).optional().describe("The role to ask for when walking in, e.g. \"the store manager\". A role, never a person's name."),
    },
    annotations: WRITE_IDEMPOTENT,
  }, (args) => runTool(async () => {
    await registerAllSources();
    return importOwnerTabPage(loadConfig(), args, {}, resolveLlmCredential());
  }));
}
