import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	resolveOAuthAccessToken: vi.fn(),
	captureInsufficientScopeResponse: vi.fn(),
}));

vi.mock("./connections", () => ({
	resolveOAuthAccessToken: mocks.resolveOAuthAccessToken,
	captureInsufficientScopeResponse: mocks.captureInsufficientScopeResponse,
}));

import { withOAuthAuthorization, withOAuthAuthorizationAll } from "./serverAuth";

const locals = { user: { _id: "u1" } } as unknown as App.Locals;
const oauthServer = {
	name: "My PC files",
	url: "https://files.example.com/mcp",
	oauthConnectionId: "conn-1",
};

describe("withOAuthAuthorization", () => {
	beforeEach(() => {
		mocks.resolveOAuthAccessToken.mockReset();
		mocks.resolveOAuthAccessToken.mockResolvedValue({ accessToken: "tok-123", state: {} });
	});

	it("turns the stored connection into a bearer header, checked against the server URL", async () => {
		const server = await withOAuthAuthorization(locals, oauthServer);
		expect(server.headers?.Authorization).toBe("Bearer tok-123");
		expect(server.oauthConnectionId).toBe("conn-1");
		expect(mocks.resolveOAuthAccessToken).toHaveBeenCalledWith(locals, "conn-1", oauthServer.url);
	});

	it("passes servers without a connection through unchanged", async () => {
		const plain = { name: "Web search", url: "https://search.example.com/mcp" };
		expect(await withOAuthAuthorization(locals, plain)).toBe(plain);
		expect(mocks.resolveOAuthAccessToken).not.toHaveBeenCalled();
	});

	it("refuses a connection without an owner, or mixed with a manual Authorization header", async () => {
		await expect(withOAuthAuthorization(undefined, oauthServer)).rejects.toThrow(/ownership/);
		await expect(
			withOAuthAuthorization(locals, { ...oauthServer, headers: { Authorization: "Bearer x" } })
		).rejects.toThrow(/either an OAuth connection or a manual/);
	});

	it("resolves a list and leaves out connections that cannot be resolved", async () => {
		mocks.resolveOAuthAccessToken
			.mockResolvedValueOnce({ accessToken: "tok-a", state: {} })
			.mockRejectedValueOnce(new Error("revoked"));
		const servers = await withOAuthAuthorizationAll(locals, [
			oauthServer,
			{ ...oauthServer, name: "Revoked", oauthConnectionId: "conn-2" },
			{ name: "Plain", url: "https://plain.example.com/mcp" },
		]);
		expect(servers.map((s) => s.name)).toEqual(["My PC files", "Plain"]);
		expect(servers[0].headers?.Authorization).toBe("Bearer tok-a");
		expect(await withOAuthAuthorizationAll(locals, undefined)).toEqual([]);
	});
});
