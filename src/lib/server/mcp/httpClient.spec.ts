import { expect, it, vi } from "vitest";
import { SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";

const callTool = vi.hoisted(() => vi.fn());
const evictFromPool = vi.hoisted(() => vi.fn());
vi.mock("./clientPool", () => ({
	getClient: async () => ({ callTool }),
	evictFromPool,
	retainClient: () => {},
	releaseClient: () => {},
}));
const { callMcpTool } = await import("./httpClient");

const closed = new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed");
const http = (status: number) =>
	new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "connection closed", { status });

it.each([
	["is not re-sent when it may have run", closed, false, 1],
	["is not re-sent after a gateway error", http(502), false, 1],
	["is re-sent when repeating it is harmless", closed, true, 2],
	["is re-sent when the session expired", http(404), false, 2],
])("a disconnected call %s", async (_, err, retryOnDisconnect, sends) => {
	callTool.mockReset().mockRejectedValueOnce(err).mockResolvedValue({ content: [] });
	const server = { name: "Server", url: "https://server.example/mcp" };
	const call = callMcpTool(server, "pay", {}, { clientKind: "intern", retryOnDisconnect });

	if (sends === 1) await expect(call).rejects.toBe(err);
	else await expect(call).resolves.toMatchObject({ isError: false });
	expect(callTool).toHaveBeenCalledTimes(sends);
	expect(evictFromPool).toHaveBeenLastCalledWith(server, undefined, "intern");
});
