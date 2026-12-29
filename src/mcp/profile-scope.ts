// Search profiles (#660) for every MCP tool. scopeToolsToSearchProfile()
// wraps server.registerTool() before any tool registers, so each tool takes
// an optional `searchProfile` (the id from list_search_profiles), runs its
// handler inside that profile (src/lib/store/profile-context.ts), and
// defaults to the owner's own profile. When the install runs more than one
// search, every result ends with a line naming the profile it ran for.
//
// The parameter is `searchProfile`, not `profile`: update_config already
// takes a `profile` (the person's profile section of config.json).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { hasOtherProfiles, requireProfile } from "../lib/profiles/registry.js";
import { activeProfileId, DEFAULT_PROFILE_ID, isValidProfileId, runInProfile } from "../lib/store/profile-context.js";
import { toolError } from "./tool-kit.js";

export const SEARCH_PROFILE_PARAM = "searchProfile";

const searchProfileSchema = z
  .string()
  .min(1)
  .optional()
  .describe("The search profile to act for: an `id` from list_search_profiles. Defaults to the owner's own profile.");

type Handler = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

/** Adds `searchProfile` to a tool's input schema: a raw zod shape, a zod object, or none. */
function withSearchProfile(inputSchema: unknown): unknown {
  if (inputSchema === undefined) return { [SEARCH_PROFILE_PARAM]: searchProfileSchema };
  if (inputSchema instanceof z.ZodObject) return inputSchema.safeExtend({ [SEARCH_PROFILE_PARAM]: searchProfileSchema });
  if (inputSchema instanceof z.ZodType) return inputSchema; // not an object (a union or pipe): the tool runs for the active profile
  return { ...(inputSchema as Record<string, unknown>), [SEARCH_PROFILE_PARAM]: searchProfileSchema };
}

function profileLine(id: string): string {
  return `Search profile: ${requireProfile(id).label} (${id})`;
}

async function runScoped(requested: string | undefined, run: () => CallToolResult | Promise<CallToolResult>): Promise<CallToolResult> {
  let profileId: string;
  try {
    profileId = requested ?? activeProfileId();
    if (!isValidProfileId(profileId)) throw new Error(`search profile "${profileId}" does not exist`);
    requireProfile(profileId);
  } catch (e) {
    return toolError(e);
  }
  const result = await runInProfile(profileId, run);
  if (profileId === DEFAULT_PROFILE_ID && !requested && !hasOtherProfiles()) return result;
  return { ...result, content: [...(result.content ?? []), { type: "text", text: profileLine(profileId) }] };
}

/** Call once, before any registerTool(), on the server createServer() builds. */
export function scopeToolsToSearchProfile(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: Record<string, unknown>, cb: Handler) => unknown;
  (server as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) => {
    const hadSchema = config.inputSchema !== undefined;
    const inputSchema = withSearchProfile(config.inputSchema);
    const scoped = inputSchema !== config.inputSchema || !hadSchema;
    const handler: Handler = scoped
      ? (args, extra) => {
          const { [SEARCH_PROFILE_PARAM]: requested, ...rest } = (args ?? {}) as Record<string, unknown>;
          // An object schema's own refinements (e.g. "at least one edit") must not pass on searchProfile alone.
          // Only an otherwise empty call is checked again: the rest is already parsed (transforms applied).
          if (config.inputSchema instanceof z.ZodObject && Object.keys(rest).length === 0) {
            const own = config.inputSchema.safeParse(rest);
            if (!own.success) return toolError(new Error(own.error.issues.map((i) => i.message).join("; ")));
          }
          return runScoped(requested as string | undefined, () => (hadSchema ? cb(rest, extra) : cb(extra)));
        }
      : (...args) => runScoped(undefined, () => cb(...args));
    return register(name, { ...config, inputSchema }, handler);
  };
}
