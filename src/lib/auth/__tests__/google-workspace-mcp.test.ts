import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  credentialFileName,
  seedWorkspaceMcpCredentials,
  workspaceMcpArgs,
  workspaceMcpCredential,
  workspaceMcpEnv,
  workspaceMcpGrantProblem,
} from "../google-workspace-mcp.js";
import { CALENDAR_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, GMAIL_READONLY_SCOPE } from "../oauth-providers/gmail.js";
import type { OAuthTokenSet } from "../oauth2.js";

const client = { clientId: "fake-client-id.apps.example.test", clientSecret: "fake-client-secret" };
const fullScope = [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE].join(" ");
const tokens: OAuthTokenSet = { accessToken: "fake-access", refreshToken: "fake-refresh", expiresAt: Date.UTC(2030, 0, 2, 3, 4, 5), scope: fullScope };

describe("google-workspace MCP launch (#490)", () => {
  it("asks for read + drafts + calendar, adds organize only when filing, never send or full", () => {
    expect(workspaceMcpArgs({ settings: {} }, { singleUser: false })).toEqual(["workspace-mcp", "--permissions", "gmail:readonly+drafts", "calendar:readonly"]);
    const filing = workspaceMcpArgs({ settings: { fileReceipts: true } }, { singleUser: true });
    expect(filing).toEqual(["workspace-mcp", "--permissions", "gmail:readonly+drafts+organize", "calendar:readonly", "--single-user"]);
    expect(workspaceMcpArgs({ settings: { fileReceipts: true, fileReceiptsDryRun: true } }, { singleUser: false })).toContain("gmail:readonly+drafts");
    for (const a of [...filing, ...workspaceMcpArgs({ settings: {} }, { singleUser: false })]) expect(a).not.toMatch(/send|full|--tools|--read-only/);
  });

  it("passes the shared client to the child env only", () => {
    const env = workspaceMcpEnv({ PATH: "/usr/bin" }, client, { credentialsDir: "/tmp/x", email: "owner@example.test" });
    expect(env).toEqual({
      PATH: "/usr/bin",
      GOOGLE_OAUTH_CLIENT_ID: client.clientId,
      GOOGLE_OAUTH_CLIENT_SECRET: client.clientSecret,
      WORKSPACE_MCP_CREDENTIALS_DIR: "/tmp/x",
      USER_GOOGLE_EMAIL: "owner@example.test",
    });
    expect(workspaceMcpEnv({}, client)).not.toHaveProperty("WORKSPACE_MCP_CREDENTIALS_DIR");
  });

  it("names the credential file the way the MCP does", () => {
    expect(credentialFileName("owner@example.test")).toBe("owner@example.test.json");
    expect(credentialFileName("o+wn/er@example.test")).toBe("o%2Bwn%2Fer@example.test.json");
  });

  it("writes the MCP's credential format with naive UTC expiry", () => {
    expect(workspaceMcpCredential(tokens, client)).toEqual({
      token: "fake-access", refresh_token: "fake-refresh", token_uri: "https://oauth2.googleapis.com/token",
      client_id: client.clientId, client_secret: client.clientSecret,
      scopes: [GMAIL_READONLY_SCOPE, GMAIL_COMPOSE_SCOPE, CALENDAR_READONLY_SCOPE], expiry: "2030-01-02T03:04:05.000",
    });
  });

  it("seeds a private temp dir and removes it on cleanup", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gwmcp-test-"));
    try {
      const { dir, cleanup } = seedWorkspaceMcpCredentials("owner@example.test", tokens, client, root);
      const file = path.join(dir, "owner@example.test.json");
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).refresh_token).toBe("fake-refresh");
      cleanup();
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("explains, by scope name only, when a grant can't be shared", () => {
    expect(workspaceMcpGrantProblem({ settings: {} }, undefined)).toMatch(/not signed in/);
    expect(workspaceMcpGrantProblem({ settings: {} }, { ...tokens, refreshToken: "" })).toMatch(/not signed in/);
    const old = workspaceMcpGrantProblem({ settings: {} }, { ...tokens, scope: GMAIL_READONLY_SCOPE });
    expect(old).toMatch(/gmail\.compose.*Re-grant/);
    expect(old).not.toMatch(/fake-/);
    expect(workspaceMcpGrantProblem({ settings: {} }, tokens)).toBeNull();
    expect(workspaceMcpGrantProblem({ settings: { fileReceipts: true } }, tokens)).toMatch(/gmail\.modify/);
  });
});
