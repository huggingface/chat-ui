import type { McpServerConfig } from "$lib/server/mcp/httpClient";
import { hasAuthHeader } from "$lib/server/mcp/hf";
import { logger } from "$lib/server/logger";
import { captureInsufficientScopeResponse, resolveOAuthAccessToken } from "./connections";

/**
 * A user-added server with its stored OAuth connection turned into a bearer header (refreshed
 * when needed), ready to connect with. Servers without a connection pass through unchanged.
 *
 * Every path that connects to a user's server needs this, not only the tool loop: resuming a
 * tool call that was parked on an `input_required` prompt reconnects with the same config.
 */
export async function withOAuthAuthorization(
	locals: App.Locals | undefined,
	server: McpServerConfig
): Promise<McpServerConfig> {
	if (!server.oauthConnectionId) return server;
	const connectionId = server.oauthConnectionId;
	if (!locals) throw new Error("MCP OAuth requires request ownership context");
	if (hasAuthHeader(server.headers)) {
		throw new Error("Use either an OAuth connection or a manual Authorization header");
	}
	const resolved = await resolveOAuthAccessToken(locals, connectionId, server.url);
	return {
		name: server.name,
		url: server.url,
		headers: {
			...(server.headers ?? {}),
			Authorization: `Bearer ${resolved.accessToken}`,
		},
		oauthConnectionId: connectionId,
		oauthChallengeHandler: async (response) => {
			await captureInsufficientScopeResponse(locals, connectionId, server.url, response);
		},
	};
}

/**
 * {@link withOAuthAuthorization} for a list. A server whose connection cannot be resolved
 * (revoked, owned by someone else, wrong URL) is left out and logged, as the tool loop does.
 */
export async function withOAuthAuthorizationAll(
	locals: App.Locals | undefined,
	servers: McpServerConfig[] | undefined
): Promise<McpServerConfig[]> {
	const resolved = await Promise.all(
		(servers ?? []).map(async (server) => {
			try {
				return await withOAuthAuthorization(locals, server);
			} catch (error) {
				logger.warn(
					{ server: server.name, err: error instanceof Error ? error.message : String(error) },
					"[mcp] rejected OAuth connection"
				);
				return null;
			}
		})
	);
	return resolved.filter((server): server is McpServerConfig => server !== null);
}
