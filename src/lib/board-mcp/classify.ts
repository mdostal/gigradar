/**
 * Classifies tools offered by a board's official MCP server as read or write.
 * Only tools explicitly listed in the platform descriptor's `readOnlyTools`
 * are classed as `"read"`. Anything new, unrecognized, or omitted counts as
 * `"write"` so an unreviewed board capability can never run without a gate.
 */

export type BoardMcpToolAccess = "read" | "write";

export interface BoardMcpToolSummary {
  name: string;
  description?: string;
}

export interface ClassifiedBoardTool {
  name: string;
  description?: string;
  access: BoardMcpToolAccess;
  /** True when the tool is explicitly listed as read-only; false for write or unknown tools. */
  knownReadOnly: boolean;
}

export function classifyBoardTool(
  tool: BoardMcpToolSummary,
  readOnlyTools: readonly string[],
): ClassifiedBoardTool {
  const knownReadOnly = readOnlyTools.includes(tool.name);
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    access: knownReadOnly ? "read" : "write",
    knownReadOnly,
  };
}

export function classifyBoardTools(
  tools: readonly BoardMcpToolSummary[],
  readOnlyTools: readonly string[],
): ClassifiedBoardTool[] {
  return tools.map((tool) => classifyBoardTool(tool, readOnlyTools));
}
