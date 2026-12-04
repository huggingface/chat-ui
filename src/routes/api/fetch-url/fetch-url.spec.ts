import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ loginEnabled: true }));
const ssrfSafeFetch = vi.hoisted(() => vi.fn());

vi.mock("$lib/server/auth", () => ({
	get loginEnabled() {
		return auth.loginEnabled;
	},
}));

vi.mock("$lib/server/logger.js", () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("$lib/server/urlSafety", () => ({
	isValidUrl: () => true,
	ssrfSafeFetch,
}));

const { GET } = await import("./+server");

function call(locals: Record<string, unknown>) {
	return GET({
		url: new URL("http://localhost/api/fetch-url?url=https%3A%2F%2Fexample.com%2F"),
		locals,
	} as unknown as Parameters<typeof GET>[0]);
}

describe("GET /api/fetch-url", () => {
	beforeEach(() => {
		auth.loginEnabled = true;
		ssrfSafeFetch.mockReset();
		ssrfSafeFetch.mockResolvedValue(
			new Response("hello", { status: 200, headers: { "content-type": "text/plain" } })
		);
	});

	it("rejects an anonymous session when login is enabled", async () => {
		await expect(call({ sessionId: "anonymous-session" })).rejects.toMatchObject({ status: 401 });
		expect(ssrfSafeFetch).not.toHaveBeenCalled();
	});

	it("fetches for a logged-in user", async () => {
		const response = await call({ sessionId: "s", user: { _id: "u" } });
		expect(response.status).toBe(200);
		expect(ssrfSafeFetch).toHaveBeenCalledOnce();
		expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
	});

	it("still serves anonymous callers when login is disabled", async () => {
		auth.loginEnabled = false;
		const response = await call({ sessionId: "anonymous-session" });
		expect(response.status).toBe(200);
	});
});
