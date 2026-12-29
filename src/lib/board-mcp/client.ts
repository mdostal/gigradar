/**
 * Client for talking to a board's official MCP server.
 *
 * Enforces:
 * - Tool classification: every tool returned by `listTools()` is classed as
 *   `read` or `write`; anything not in the platform's `readOnlyTools` counts
 *   as `write`.
 * - Read/write separation: `callReadTool()` refuses any tool classed as
 *   `write`.
 * - Approval gate: `callWriteTool()` requires an explicit `BoardWriteApproval`
 *   (or an internal submit-adapter token for `apply_to_job` when called from
 *   `attemptSubmit()` after `evaluateAutoFire()`).
 * - Untrusted data: all text returned by the board is sanitized and wrapped as
 *   untrusted data, never as instructions.
 * - Secret hygiene: access tokens are only attached to the HTTP Authorization
 *   header and are never logged or included in errors.
 */

import { publicSearchArgs } from "./search-filters.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { PUBLIC_SEARCH_ENDPOINTS, getPlatform, type PlatformDescriptor } from "../accounts/platforms.js";
import { classifyBoardTool, classifyBoardTools, type ClassifiedBoardTool } from "./classify.js";
import { sanitizeBoardText, wrapUntrustedBoardData, type UntrustedBoardData } from "./untrusted.js";

export interface BoardWriteApproval {
  readonly approved: true;
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly reason?: string;
}

export class BoardWriteApprovalRequiredError extends Error {
  readonly toolName: string;
  readonly platformId: string;

  constructor(platformId: string, toolName: string) {
    super(`gigradar board-mcp: write tool "${toolName}" on "${platformId}" requires explicit owner approval.`);
    this.name = "BoardWriteApprovalRequiredError";
    this.platformId = platformId;
    this.toolName = toolName;
  }
}

export class BoardReadOnlyViolationError extends Error {
  readonly toolName: string;
  readonly platformId: string;

  constructor(platformId: string, toolName: string) {
    super(`gigradar board-mcp: tool "${toolName}" on "${platformId}" is classed as write and cannot be called through callReadTool().`);
    this.name = "BoardReadOnlyViolationError";
    this.platformId = platformId;
    this.toolName = toolName;
  }
}

export interface BoardMcpClientOptions {
  platformId: string;
  /** Optional custom transport (e.g., InMemoryTransport in tests). */
  transport?: Transport;
  /** Access token for HTTP Bearer auth when using the default StreamableHTTP transport. */
  accessToken?: string;
  /** Override endpoint URL (defaults to platform.mcp.endpoint). */
  endpoint?: string;
}

export interface BoardMcpCallResult {
  readonly rawText: string;
  readonly parsed: unknown;
  readonly isError: boolean;
}

function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text") {
      const text = (item as { text?: unknown }).text;
      if (typeof text === "string") parts.push(sanitizeBoardText(text));
    }
  }
  return parts.join("\n");
}

function tryParseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export class BoardMcpClient {
  readonly platform: PlatformDescriptor;
  private readonly client: Client;
  private readonly transport: Transport;
  private connected = false;

  constructor(options: BoardMcpClientOptions) {
    const platform = getPlatform(options.platformId);
    if (!platform?.mcp) {
      throw new Error(`gigradar board-mcp: platform "${options.platformId}" has no official MCP endpoint configured.`);
    }
    this.platform = platform;
    this.client = new Client({ name: "gigradar-board-mcp-client", version: "1.0.0" });

    if (platform.mcp.mode === "public") {
      const id = platform.id;
      if ((id !== "dice" && id !== "himalayas") || platform.mcp.endpoint !== PUBLIC_SEARCH_ENDPOINTS[id]
          || options.endpoint !== undefined || options.transport !== undefined) {
        throw new Error("Public job search requires its official transport and endpoint.");
      }
      this.transport = new StreamableHTTPClientTransport(new URL(platform.mcp.endpoint), {
        // The SDK opens a GET stream as well as posting requests.
        fetch: (url, init) => fetch(url, { ...init, credentials: "omit", redirect: "error" }),
      });
    } else if (options.transport) {
      this.transport = options.transport;
    } else {
      const endpoint = options.endpoint ?? platform.mcp.endpoint;
      const headers: Record<string, string> = {};
      if (options.accessToken) {
        headers["Authorization"] = `Bearer ${options.accessToken}`;
      }
      this.transport = new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers },
      });
    }
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await this.client.connect(this.transport);
    this.connected = true;
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    await this.client.close();
  }

  /** Lists all tools offered by the board's MCP server, classed as read or write. */
  async listTools(): Promise<ClassifiedBoardTool[]> {
    await this.connect();
    const result = await this.client.listTools();
    const readOnlyTools = this.platform.mcp?.readOnlyTools ?? [];
    return classifyBoardTools(
      result.tools.filter(t => this.platform.mcp?.mode !== "public" || t.name === "search_jobs").map((t) => ({ name: t.name, description: t.description })),
      readOnlyTools,
    );
  }

  /** Calls a tool only if it is explicitly classed as read-only. */
  async callReadTool(
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<UntrustedBoardData<BoardMcpCallResult>> {
    const readOnlyTools = this.platform.mcp?.readOnlyTools ?? [];
    const classified = classifyBoardTool({ name: toolName }, readOnlyTools);
    if (classified.access !== "read" || (this.platform.mcp?.mode === "public" && toolName !== "search_jobs")) {
      throw new BoardReadOnlyViolationError(this.platform.id, toolName);
    }
    if (this.platform.mcp?.mode === "public") {
      const schema = this.platform.id === "dice" ? publicSearchArgs.dice : publicSearchArgs.himalayas;
      args = schema.parse(args);
    }
    return this.invokeTool(toolName, args);
  }

  /**
   * Calls a write tool on the board's MCP server. Requires explicit owner
   * approval (`approved: true` with non-empty `approvedBy` and `approvedAt`).
   */
  async callWriteTool(
    toolName: string,
    args: Record<string, unknown>,
    approval: BoardWriteApproval | undefined,
  ): Promise<UntrustedBoardData<BoardMcpCallResult>> {
    if (this.platform.mcp?.mode === "public") {
      throw new BoardReadOnlyViolationError(this.platform.id, toolName);
    }
    if (
      !approval ||
      approval.approved !== true ||
      typeof approval.approvedBy !== "string" ||
      approval.approvedBy.trim().length === 0 ||
      typeof approval.approvedAt !== "string" ||
      approval.approvedAt.trim().length === 0
    ) {
      throw new BoardWriteApprovalRequiredError(this.platform.id, toolName);
    }
    return this.invokeTool(toolName, args);
  }

  private async invokeTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<UntrustedBoardData<BoardMcpCallResult>> {
    await this.connect();
    const result = await this.client.callTool({ name: toolName, arguments: args });
    const rawText = extractTextFromContent(result.content);
    const parsed = this.platform.mcp?.mode === "public" && result.structuredContent
      ? result.structuredContent : tryParseJson(rawText);
    const isError = result.isError === true;
    return wrapUntrustedBoardData(`board-mcp:${this.platform.id}:${toolName}`, {
      rawText,
      parsed,
      isError,
    });
  }
}

/**
 * Convenience helper: opens a BoardMcpClient, runs `fn`, and always closes it.
 */
export async function withBoardMcpClient<T>(
  options: BoardMcpClientOptions,
  fn: (client: BoardMcpClient) => Promise<T>,
): Promise<T> {
  const client = new BoardMcpClient(options);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    await client.close();
  }
}
