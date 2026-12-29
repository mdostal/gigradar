// MCP tools for search profiles (#660): one install runs separate job
// searches for more than one person. The owner adds, pauses, resumes and
// removes a profile here; every other tool takes `searchProfile` to act for
// one (src/mcp/profile-scope.ts). The registry and the per-profile data
// directories are src/lib/profiles/registry.ts.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { addProfile, listProfiles, pauseProfile, removeProfile, resumeProfile } from "../../lib/profiles/registry.js";
import { suggestProfileMatches } from "../../lib/profiles/suggest.js";
import { activeProfileId } from "../../lib/store/profile-context.js";
import { READ_ONLY, WRITE, WRITE_IDEMPOTENT, gigKeySchema, runTool } from "../tool-kit.js";

const profileIdSchema = z.string().trim().min(1).describe("The search profile's `id` from list_search_profiles.");

export function registerSearchProfileTools(server: McpServer) {
  server.registerTool(
    "list_search_profiles",
    {
      title: "List search profiles",
      description:
        "Returns every search profile on this install: the owner's own (id 'owner', the default) and one per other person whose " +
        "job search it runs, with status (active or paused) and what each person agreed may be sent for them. `active` is the " +
        "profile this call ran for.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => runTool(() => ({ active: activeProfileId(), profiles: listProfiles() })),
  );

  server.registerTool(
    "add_search_profile",
    {
      title: "Add a search profile for another person",
      description:
        "Adds a separate job search for another person, with their own profile, needs, rates, sources, resumes, answers and store. " +
        "It starts in manual submit mode with no auto-fire rules, so nothing is sent for them until the owner changes that " +
        "(set_submit_policy with searchProfile). Requires a record of what the person agreed may be sent for them. Only the " +
        "owner's public, sign-in-free sources are copied; nothing else of the owner's is.",
      inputSchema: {
        id: z.string().trim().min(1).optional().describe("Lowercase id (letters, digits, dashes). Derived from the label when omitted."),
        label: z.string().trim().min(1).describe("Display name for this search."),
        person: z
          .object({
            name: z.string().trim().min(1),
            roles: z.array(z.string()),
            skills: z.array(z.string()),
            timezone: z.string().trim().min(1),
          })
          .describe("The person's own profile."),
        groups: z.array(z.unknown()).min(1).describe("Their needs groups, the same shape as config.groups (rates, location, engagement types)."),
        mayShare: z
          .array(z.string().trim().min(1))
          .min(1)
          .describe("What the person agreed may be sent for them, e.g. 'name', 'email', 'resume', 'rate'."),
        consentNote: z.string().trim().min(1).optional().describe("How and when they agreed."),
      },
      annotations: WRITE,
    },
    ({ id, label, person, groups, mayShare, consentNote }) =>
      runTool(() => addProfile({ id, label, person, groups, consent: { mayShare, note: consentNote } })),
  );

  server.registerTool(
    "pause_search_profile",
    {
      title: "Pause a search profile",
      description: "Pauses another person's search: scans skip it and nothing is submitted for it. Its data stays. The owner's own profile cannot be paused (use the kill switch).",
      inputSchema: { id: profileIdSchema },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id }) => runTool(() => pauseProfile(id)),
  );

  server.registerTool(
    "resume_search_profile",
    {
      title: "Resume a paused search profile",
      description: "Resumes a paused search profile: scans run for it again, under its own submit policy.",
      inputSchema: { id: profileIdSchema },
      annotations: WRITE_IDEMPOTENT,
    },
    ({ id }) => runTool(() => resumeProfile(id)),
  );

  server.registerTool(
    "remove_search_profile",
    {
      title: "Remove a search profile and delete its data",
      description:
        "Removes another person's search and deletes all of that person's data on this install: config, keys, sessions, resumes, " +
        "answers, gigs, drafts, applications and mail outcomes. `confirm` must repeat the id. Cannot be undone.",
      inputSchema: { id: profileIdSchema, confirm: z.string().describe("Repeat the id to confirm deleting the data.") },
      annotations: { ...WRITE_IDEMPOTENT, destructiveHint: true },
    },
    ({ id, confirm }) => runTool(() => removeProfile(id, confirm)),
  );

  server.registerTool(
    "suggest_profile_matches",
    {
      title: "Suggest other search profiles a gig fits",
      description:
        "Scores one gig of the active search profile against every other active profile's needs and returns, per profile it " +
        "passes for, only the id, label, score, tier and whether it fits there better. No other profile's data is returned.",
      inputSchema: { gigKey: gigKeySchema },
      annotations: READ_ONLY,
    },
    ({ gigKey }) => runTool(() => suggestProfileMatches(gigKey)),
  );
}
