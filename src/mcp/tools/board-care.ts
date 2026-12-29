// Board care tools (#661): get_board_care, record_board_care_check and
// set_board_care_item_status. They work on the raw config
// (readRawConfig()), never loadConfig(), and never touch a board: the
// agent reads the site in its own browser, records what it saw, and marks
// a fix applied only after it applied it. An `approved` mark is not proof
// the owner approved (#751): nothing treats it as owner approval.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { readBoardCare, recordBoardCareCheck } from "../../lib/accounts/board-care/index.js";
import { OWNER_TASK_KINDS } from "../../lib/accounts/board-care/owner-queue.js";
import { ProfileFieldsSchema } from "../../lib/accounts/profile-snapshot.js";
import { readRawConfig } from "../../lib/config/save.js";
import { CARE_ITEM_STATUSES, setCareItemStatus, type CareItemStatus } from "../../lib/store/board-care.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, runTool } from "../tool-kit.js";
import { redactSecrets } from "./config.js";

const Url = z.url().max(2000);
const Count = z.number().int().min(0).max(100_000);

/** What the agent read on the site just now. Peers are numbers only: no text from another member is ever stored. */
export const SiteObservationsInput = z.strictObject({
  signedIn: z.boolean().optional().describe("Whether the stored session was signed in."),
  editor: ProfileFieldsSchema.optional().describe("The saved profile as the editor shows it."),
  public: z.strictObject({
    reachable: z.boolean().describe("False when the public page did not load for a signed-out client."),
    fields: ProfileFieldsSchema.optional(),
    url: Url.optional(),
  }).optional().describe("The public page read as a client sees it (signed out)."),
  resume: z.strictObject({ title: z.string().min(1).max(300), uploadedAt: z.string().max(40).optional() }).nullable().optional()
    .describe("The resume file the board has on file (title and upload date where shown); null when it has none."),
  inbox: z.strictObject({ unread: Count, url: Url.optional() }).optional(),
  matches: z.strictObject({ open: Count, url: Url.optional() }).optional(),
  newFeatures: z.array(z.strictObject({ title: z.string().min(1).max(300), url: Url.optional(), paid: z.boolean().optional() })).max(50).optional(),
  peers: z.array(z.strictObject({
    introLength: Count.optional(), roles: Count.optional(), images: Count.optional(), testimonials: Count.optional(),
    offerWords: Count.optional(), offerNamesPrice: z.boolean().optional(),
  })).max(50).optional().describe("Similar members the board itself shows, as counts only. Never their text."),
  ownerTasks: z.array(z.strictObject({
    kind: z.enum(OWNER_TASK_KINDS), title: z.string().min(1).max(300),
    minutes: z.number().int().positive().max(600).optional(), why: z.string().max(500).optional(), url: Url.optional(),
  })).max(20).optional().describe("Owner-only work found on the site: an interview, test, video, sign-in or agreement."),
});

export function registerBoardCareTools(server: McpServer): void {
  server.registerTool(
    "get_board_care",
    {
      title: "Get board care",
      description: "The weekly board care rota: each account's weekday (spread evenly, at most dailyMax a day), the sites due today with missed days caught up oldest first, what was fixed since yesterday, the fixes waiting for approval with their exact text, the confirmed facts the owner's policy lets you apply, at most three owner-only tasks, sites not checked in 7 days, and each site's latest check. Writes nothing; null when board care is off.",
      annotations: READ_ONLY,
    },
    () => runTool(() => redactSecrets(readBoardCare(readRawConfig()) ?? null)),
  );

  server.registerTool(
    "record_board_care_check",
    {
      title: "Record a board care check",
      description: "Check one site and store the result. Pass what you read just now: the session, the editor, the public page as a signed-out client sees it, the resume on file, the inbox and matches, new features, owner-only tasks, and similar members as counts only. Stored snapshots, the profile audit and the platform watch fill in what you leave out. Returns a status per area (signed in, published, location, resume, availability, roles, setup, images, features, inbox) and the fixes: mode apply only for a plain fact the owner confirmed under an apply policy; claims, rates, headlines, deletions, messages, joins and terms always wait for approval. Never edits the board.",
      inputSchema: { accountId: z.string().min(1), observed: SiteObservationsInput.optional() },
      annotations: WRITE,
    },
    ({ accountId, observed }) => runTool(() => recordBoardCareCheck(readRawConfig(), accountId, observed ?? {})),
  );

  server.registerTool(
    "set_board_care_item_status",
    {
      title: "Set a board care item status",
      description: "Mark a board care fix applied (after you applied it on the board), approved (only when the owner said yes; the mark is not proof of that, so the fix is listed under markedApproved, never as ready: confirm with the owner before applying it) or dismissed, or an owner task done or dismissed. Applied fixes and done tasks show in the next daily brief as fixed. A check that no longer finds an item resolves it by itself.",
      inputSchema: { id: z.string().min(1), status: z.enum(CARE_ITEM_STATUSES.filter((s) => s !== "resolved") as [CareItemStatus, ...CareItemStatus[]]) },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id, status }) => runTool(() => {
      if (!setCareItemStatus(id, status, new Date().toISOString())) throw new Error(`no board care item with id "${id}"`);
      return { id, status };
    }),
  );
}
