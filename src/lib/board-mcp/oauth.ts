/**
 * OAuth connection lifecycle for a board's official MCP server.
 *
 * Reuses `src/lib/auth/oauth2.ts` so tokens are stored in the same encrypted
 * local vault or Portunus backend as every other OAuth credential in gigradar,
 * and are NEVER logged or returned to callers outside the MCP transport.
 */

import { getPlatform, type PlatformDescriptor } from "../accounts/platforms.js";
import {
  buildAuthorizationUrl,
  deleteTokenSet,
  exchangeCodeForTokens,
  getValidAccessToken,
  loadTokenSet,
  openSignInAddress,
  storeTokenSet,
  type OAuthProvider,
} from "../auth/oauth2.js";
import { resolveOAuthClientCredentials } from "../auth/oauth-credentials.js";
import type { SessionBackendId } from "../auth/session-backend.js";
import { runInProfile } from "../store/profile-context.js";
import type { SourceConfig } from "../types.js";

export function oauthProviderForPlatform(platform: PlatformDescriptor): OAuthProvider | undefined {
  if (!platform.mcp?.oauth) return undefined;
  const { authorizeUrl, tokenUrl, scope, clientIdSetting, clientSecretSetting } = platform.mcp.oauth;
  return {
    id: `board-mcp-${platform.id}`,
    authorizeUrl,
    tokenUrl,
    scope,
    clientIdSetting,
    clientSecretSetting,
  };
}

function requirePlatformMcpProvider(platformId: string): { platform: PlatformDescriptor; provider: OAuthProvider } {
  const platform = getPlatform(platformId);
  if (!platform?.mcp?.oauth) {
    throw new Error(`gigradar board-mcp: platform "${platformId}" has no MCP OAuth provider configured.`);
  }
  const provider = oauthProviderForPlatform(platform)!;
  return { platform, provider };
}

/**
 * Starts the one-time OAuth2+PKCE authorization flow for a board's MCP server.
 * Returns the authorization URL and CSRF state; never logs or returns secrets.
 */
export async function startBoardMcpOAuth(
  platformId: string,
  sourceId: string,
  clientId?: string,
): Promise<{ url: string; state: string; platformId: string; sourceId: string }> {
  const { provider } = requirePlatformMcpProvider(platformId);
  const resolvedClientId = clientId ?? resolveOAuthClientCredentials(sourceId, provider).clientId;
  await openSignInAddress();
  const { url, state } = buildAuthorizationUrl(provider, sourceId, resolvedClientId);
  return { url, state, platformId, sourceId };
}

/**
 * Completes the OAuth2 callback, stores the token set via the configured
 * credential backend, and returns only a connection status — never the tokens.
 */
export async function finishBoardMcpOAuth(
  platformId: string,
  code: string,
  state: string,
  backend: SessionBackendId,
  resolveCredentials?: (sourceId: string) => { clientId: string; clientSecret: string },
): Promise<{ connected: true; platformId: string; sourceId: string }> {
  const { provider } = requirePlatformMcpProvider(platformId);
  const resolver = resolveCredentials ?? ((sid: string) => resolveOAuthClientCredentials(sid, provider));
  const { sourceId, profileId, tokenSet } = await exchangeCodeForTokens(provider, code, state, resolver);
  // Search profiles (#660): stored for whoever started the sign-in.
  await runInProfile(profileId, () => storeTokenSet(provider, sourceId, tokenSet, backend));
  return { connected: true, platformId, sourceId };
}

/**
 * Returns whether an OAuth token set is stored for this board's MCP server.
 * Never returns or logs token values.
 */
export async function isBoardMcpConnected(
  platformId: string,
  sourceId: string,
  backend: SessionBackendId,
): Promise<boolean> {
  const platform = getPlatform(platformId);
  if (!platform?.mcp?.oauth) return false;
  const provider = oauthProviderForPlatform(platform)!;
  try {
    const tokenSet = await loadTokenSet(provider, sourceId, backend);
    return tokenSet.accessToken.length > 0 || tokenSet.refreshToken.length > 0;
  } catch {
    return false;
  }
}

/** Disconnects the board's MCP server by removing its stored token set. */
export async function disconnectBoardMcp(
  platformId: string,
  sourceId: string,
  backend: SessionBackendId,
): Promise<void> {
  const { provider } = requirePlatformMcpProvider(platformId);
  await deleteTokenSet(provider, sourceId, backend);
}

/**
 * Resolves a valid access token for the board's MCP server (refreshing if
 * needed). Internal to the board-mcp layer — callers must never log or return
 * the returned string.
 */
export async function resolveBoardMcpAccessToken(
  platformId: string,
  sourceId: string,
  backend: SessionBackendId,
  cfg?: SourceConfig,
): Promise<string> {
  const { provider } = requirePlatformMcpProvider(platformId);
  const clientIdFromCfg = cfg?.settings?.[provider.clientIdSetting];
  const clientSecretFromCfg = cfg?.settings?.[provider.clientSecretSetting];
  const credentials =
    typeof clientIdFromCfg === "string" && typeof clientSecretFromCfg === "string"
      ? { clientId: clientIdFromCfg, clientSecret: clientSecretFromCfg }
      : resolveOAuthClientCredentials(sourceId, provider);
  return getValidAccessToken(provider, sourceId, backend, credentials.clientId, credentials.clientSecret);
}
