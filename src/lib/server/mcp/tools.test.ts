import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sanitizeJsonSchema, getOpenAiToolsForMcp, resetMcpToolsCache } from "./tools";
import type { McpServerConfig } from "./httpClient";
import { logger } from "$lib/server/logger";

vi.mock("$lib/server/config", () => ({ config: { EXA_API_KEY: "exa-secret-key" } }));

// In-memory MCP servers keyed by URL: each listTools call is recorded so tests
// can assert exactly which servers were (re-)listed vs served from the cache.
// an array answers one call per element and repeats its last, hang never answers
type MockResponse = { tools: unknown[] } | Error | "hang";
const mcpMock = vi.hoisted(() => ({
	listToolsCalls: [] as string[],
	responses: new Map<string, MockResponse | MockResponse[]>(),
}));

vi.mock("@modelcontextprotocol/client", () => ({
	Client: class {
		private url = "";
		// Session clients register one per declared capability; listing never invokes them.
		setRequestHandler() {}
		async connect(transport: { url?: unknown }) {
			this.url = String(transport.url ?? "");
		}
		async listTools() {
			mcpMock.listToolsCalls.push(this.url);
			const scripted = mcpMock.responses.get(this.url);
			const response = Array.isArray(scripted)
				? scripted.length > 1
					? scripted.shift()
					: scripted[0]
				: scripted;
			if (!response) return { tools: [] };
			if (response instanceof Error) throw response;
			if (response === "hang") return new Promise<never>(() => {});
			return response;
		}
		async close() {}
	},
	StreamableHTTPClientTransport: class {
		url: unknown;
		constructor(url: unknown) {
			this.url = url;
		}
	},
	SSEClientTransport: class {
		url: unknown;
		constructor(url: unknown) {
			this.url = url;
		}
	},
}));

// The real `write_file` inputSchema served today by hf.co/mcp. The properties
// `private`, `revision`, `commit_message`, `commit_description` are shaped
// `{ description, default: null }` with NO `type`, which strict providers
// (Fireworks) reject under tool_choice:"auto" — taking down the whole tools array.
const writeFileSchema: Record<string, unknown> = {
	$schema: "http://json-schema.org/draft-07/schema#",
	additionalProperties: false,
	type: "object",
	required: ["content", "repo_id", "path_in_repo"],
	properties: {
		content: { description: "String content to write to the Hub.", type: "string" },
		repo_id: { description: "Hub repo id, or bucket id when repo_type is bucket.", type: "string" },
		path_in_repo: { description: "File path to create in the repo.", type: "string" },
		repo_type: {
			default: "model",
			description: "Repository type.",
			enum: ["model", "dataset", "space", "bucket"],
			type: "string",
		},
		create_pr: {
			default: false,
			description: "Open repo uploads as a pull request.",
			type: "boolean",
		},
		// the four offenders: no `type`, `default: null`
		private: { default: null, description: "Optional privacy setting." },
		revision: { default: null, description: "Branch or revision for repo uploads." },
		commit_message: { default: null, description: "Optional commit message." },
		commit_description: { default: null, description: "Optional commit description." },
	},
};

describe("sanitizeJsonSchema", () => {
	it("adds a `type` to type-less properties and drops their null defaults", () => {
		const out = sanitizeJsonSchema(writeFileSchema);
		const props = out.properties as Record<string, Record<string, unknown>>;
		for (const key of ["private", "revision", "commit_message", "commit_description"]) {
			expect(props[key].type).toBe("string");
			expect("default" in props[key]).toBe(false);
		}
	});

	it("leaves typed/enum properties and non-null defaults untouched", () => {
		const out = sanitizeJsonSchema(writeFileSchema);
		const props = out.properties as Record<string, Record<string, unknown>>;
		expect(props.repo_id).toEqual({
			description: "Hub repo id, or bucket id when repo_type is bucket.",
			type: "string",
		});
		expect(props.repo_type.enum).toEqual(["model", "dataset", "space", "bucket"]);
		expect(props.repo_type.type).toBe("string");
		expect(props.repo_type.default).toBe("model");
		expect(props.create_pr.default).toBe(false);
		expect(props.create_pr.type).toBe("boolean");
	});

	it("preserves boolean additionalProperties and the required array", () => {
		const out = sanitizeJsonSchema(writeFileSchema);
		expect(out.additionalProperties).toBe(false);
		expect(out.required).toEqual(["content", "repo_id", "path_in_repo"]);
		expect(out.type).toBe("object");
	});

	it("leaves an empty {} property as match-anything (hf.co/mcp store_files `files`)", () => {
		const out = sanitizeJsonSchema({ type: "object", properties: { files: {} } });
		const props = out.properties as Record<string, Record<string, unknown>>;
		expect(props.files).toEqual({});
	});

	it("preserves an arbitrary additionalProperties map (hf.co/mcp `hf_jobs.args`)", () => {
		const out = sanitizeJsonSchema({
			type: "object",
			properties: {
				args: { type: "object", description: "Args as a JSON object", additionalProperties: {} },
			},
		});
		const props = out.properties as Record<string, Record<string, unknown>>;
		// must NOT be narrowed to { type: "string" } — that would reject non-string values
		expect(props.args.additionalProperties).toEqual({});
	});

	it("infers object (not string) for patternProperties maps and sanitizes their sub-schemas", () => {
		const out = sanitizeJsonSchema({
			patternProperties: { "^x-": { default: null, description: "header value" } },
		});
		expect(out.type).toBe("object");
		const pp = out.patternProperties as Record<string, Record<string, unknown>>;
		expect(pp["^x-"].type).toBe("string");
		expect("default" in pp["^x-"]).toBe(false);
	});

	it("infers object for a schema defined only via additionalProperties", () => {
		const out = sanitizeJsonSchema({ additionalProperties: { type: "string" } });
		expect(out.type).toBe("object");
		expect(out.additionalProperties).toEqual({ type: "string" });
	});

	it("recurses into nested object properties and array items", () => {
		const out = sanitizeJsonSchema({
			type: "object",
			properties: {
				nested: { type: "object", properties: { inner: { default: null, description: "x" } } },
				list: { type: "array", items: { default: null, description: "y" } },
			},
		});
		const props = out.properties as Record<string, Record<string, unknown>>;
		const inner = (props.nested.properties as Record<string, Record<string, unknown>>).inner;
		expect(inner.type).toBe("string");
		expect("default" in inner).toBe(false);
		expect((props.list.items as Record<string, unknown>).type).toBe("string");
	});

	it("does not coerce a node that already implies a type via combinators", () => {
		const out = sanitizeJsonSchema({
			type: "object",
			properties: { choice: { anyOf: [{ type: "string" }, { type: "number" }] } },
		});
		const props = out.properties as Record<string, Record<string, unknown>>;
		expect("type" in props.choice).toBe(false);
	});

	it("is idempotent", () => {
		const once = sanitizeJsonSchema(writeFileSchema);
		const twice = sanitizeJsonSchema(once);
		expect(twice).toEqual(once);
	});

	it("does not mutate the input", () => {
		const before = JSON.stringify(writeFileSchema);
		sanitizeJsonSchema(writeFileSchema);
		expect(JSON.stringify(writeFileSchema)).toBe(before);
	});
});

const SERVER_A: McpServerConfig = { name: "Server A", url: "https://a.example/mcp" };
const SERVER_B: McpServerConfig = { name: "Server B", url: "https://b.example/mcp" };

const searchTool = {
	name: "search",
	description: "Search things",
	inputSchema: { type: "object", properties: { q: { type: "string" } } },
};
const fetchTool = {
	name: "fetch_page",
	description: "Fetch a page",
	inputSchema: { type: "object", properties: { url: { type: "string" } } },
};

describe("getOpenAiToolsForMcp per-server cache", () => {
	beforeEach(() => {
		resetMcpToolsCache();
		mcpMock.listToolsCalls.length = 0;
		mcpMock.responses.clear();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("serves repeat requests from the cache instead of re-listing", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });

		const first = await getOpenAiToolsForMcp([SERVER_A]);
		const second = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url]);
		expect(first.tools.map((t) => t.function.name)).toEqual(["search"]);
		expect(first.tools[0].function.parameters).toMatchObject({ type: "object" });
		expect(second.tools.map((t) => t.function.name)).toEqual(["search"]);
		expect(second.mapping.search).toMatchObject({
			fnName: "search",
			server: "Server A",
			tool: "search",
		});
		// The server's own schema survives the cache round trip: the preflight
		// check reads it from here, and it must be the unsanitized one.
		expect(second.mapping.search?.inputSchema).toEqual(searchTool.inputSchema);
	});

	it("fetches only servers missing from the cache when the selection grows", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });
		mcpMock.responses.set(SERVER_B.url, { tools: [fetchTool] });

		await getOpenAiToolsForMcp([SERVER_A]);
		const merged = await getOpenAiToolsForMcp([SERVER_A, SERVER_B]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url, SERVER_B.url]);
		expect(merged.tools.map((t) => t.function.name)).toEqual(["search", "fetch_page"]);
	});

	it("re-lists a server after its entry expires", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-11T12:00:00Z"));
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });

		await getOpenAiToolsForMcp([SERVER_A]);
		vi.setSystemTime(new Date("2026-06-11T12:01:01Z")); // past the 60s TTL
		await getOpenAiToolsForMcp([SERVER_A]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url, SERVER_A.url]);
	});

	it("keys entries by headers so per-user auth does not share a cache entry", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });
		const asUser1 = { ...SERVER_A, headers: { Authorization: "Bearer hf_user1" } };
		const asUser2 = { ...SERVER_A, headers: { Authorization: "Bearer hf_user2" } };

		await getOpenAiToolsForMcp([asUser1]);
		await getOpenAiToolsForMcp([asUser2]);
		await getOpenAiToolsForMcp([asUser1]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url, SERVER_A.url]);
	});

	it("hits the cache when only the display name changes, mapping to the new name", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });

		await getOpenAiToolsForMcp([SERVER_A]);
		const renamed = await getOpenAiToolsForMcp([{ ...SERVER_A, name: "Renamed" }]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url]);
		expect(renamed.mapping.search?.server).toBe("Renamed");
	});

	it("suffixes colliding tool names with the server name", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });
		mcpMock.responses.set(SERVER_B.url, { tools: [searchTool] });

		const { tools, mapping } = await getOpenAiToolsForMcp([SERVER_A, SERVER_B]);

		expect(tools.map((t) => t.function.name)).toEqual(["search", "search_Server_B"]);
		expect(mapping.search.server).toBe("Server A");
		expect(mapping.search_Server_B.server).toBe("Server B");
	});
});

describe("getOpenAiToolsForMcp failed listings", () => {
	const listingsOf = (server: McpServerConfig) =>
		mcpMock.listToolsCalls.filter((url) => url === server.url).length;

	beforeEach(() => {
		resetMcpToolsCache();
		mcpMock.listToolsCalls.length = 0;
		mcpMock.responses.clear();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("retries a failed listing once and caches the tools it then gets", async () => {
		const warn = vi.spyOn(logger, "warn");
		mcpMock.responses.set(SERVER_A.url, [new Error("boom"), { tools: [searchTool] }]);

		const first = await getOpenAiToolsForMcp([SERVER_A]);
		await getOpenAiToolsForMcp([SERVER_A]);

		expect(first.tools.map((t) => t.function.name)).toEqual(["search"]);
		expect(first.failed).toEqual([]);
		expect(listingsOf(SERVER_A)).toBe(2);
		expect(warn).not.toHaveBeenCalled();
	});

	it("reports the server that failed twice and keeps the others' tools", async () => {
		mcpMock.responses.set(SERVER_A.url, new Error("boom"));
		mcpMock.responses.set(SERVER_B.url, { tools: [fetchTool] });

		const { tools, failed } = await getOpenAiToolsForMcp([SERVER_A, SERVER_B]);

		expect(tools.map((t) => t.function.name)).toEqual(["fetch_page"]);
		expect(failed).toEqual(["Server A"]);
		expect(listingsOf(SERVER_A)).toBe(2);
		expect(listingsOf(SERVER_B)).toBe(1);
	});

	it("warns with the server and the error class, never the message, URL or headers", async () => {
		const warn = vi.spyOn(logger, "warn");
		const server: McpServerConfig = {
			name: "Hugging Face",
			url: "https://hub.example/mcp?key=url-secret",
			headers: { Authorization: "Bearer hf_header_secret" },
		};
		class GatewayError extends Error {
			override name = "GatewayError";
			code = "ECONNRESET";
		}
		mcpMock.responses.set(
			server.url,
			new GatewayError(`POST ${server.url} failed with Bearer hf_header_secret`)
		);

		await getOpenAiToolsForMcp([server]);

		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toMatchObject({
			server: "Hugging Face",
			errorClass: "GatewayError",
			code: "ECONNRESET",
		});
		const logged = JSON.stringify(warn.mock.calls);
		expect(logged).not.toContain("url-secret");
		expect(logged).not.toContain("hf_header_secret");
	});

	it("remembers a failure briefly instead of listing again on every request", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-12-14T21:36:00Z"));
		const warn = vi.spyOn(logger, "warn");
		mcpMock.responses.set(SERVER_A.url, new Error("boom"));

		await getOpenAiToolsForMcp([SERVER_A]);
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });
		const during = await getOpenAiToolsForMcp([SERVER_A]);

		expect(during.tools).toEqual([]);
		expect(during.failed).toEqual(["Server A"]);
		expect(listingsOf(SERVER_A)).toBe(2);
		expect(warn).toHaveBeenCalledTimes(1);

		vi.setSystemTime(new Date("2026-12-14T21:36:31Z"));
		const after = await getOpenAiToolsForMcp([SERVER_A]);

		expect(after.tools.map((t) => t.function.name)).toEqual(["search"]);
		expect(after.failed).toEqual([]);
		expect(listingsOf(SERVER_A)).toBe(3);
	});

	it("gives up on a server that never answers at the deadline, without a second attempt", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(logger, "warn");
		mcpMock.responses.set(SERVER_A.url, "hang");
		mcpMock.responses.set(SERVER_B.url, { tools: [fetchTool] });

		const pending = getOpenAiToolsForMcp([SERVER_A, SERVER_B]);
		await vi.advanceTimersByTimeAsync(30_000);
		const { tools, failed } = await pending;

		expect(tools.map((t) => t.function.name)).toEqual(["fetch_page"]);
		expect(failed).toEqual(["Server A"]);
		expect(listingsOf(SERVER_A)).toBe(1);
		expect(warn.mock.calls[0][0]).toMatchObject({
			server: "Server A",
			errorClass: "McpListTimeoutError",
		});

		const next = await getOpenAiToolsForMcp([SERVER_A]);
		expect(next.failed).toEqual(["Server A"]);
		expect(listingsOf(SERVER_A)).toBe(1);
	});

	it("neither warns nor remembers when the caller stopped the turn", async () => {
		const warn = vi.spyOn(logger, "warn");
		const stop = new AbortController();
		mcpMock.responses.set(SERVER_A.url, "hang");

		const pending = getOpenAiToolsForMcp([SERVER_A], { signal: stop.signal });
		stop.abort();
		await pending;
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });
		const next = await getOpenAiToolsForMcp([SERVER_A]);

		expect(warn).not.toHaveBeenCalled();
		expect(next.tools.map((t) => t.function.name)).toEqual(["search"]);
	});
});

describe("getOpenAiToolsForMcp tool annotations", () => {
	beforeEach(() => {
		resetMcpToolsCache();
		mcpMock.listToolsCalls.length = 0;
		mcpMock.responses.clear();
	});

	it("carries declared hints through to the mapping", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [
				{
					...searchTool,
					annotations: {
						readOnlyHint: true,
						destructiveHint: false,
						idempotentHint: true,
						openWorldHint: true,
					},
				},
			],
		});

		const { mapping } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mapping.search.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
	});

	// Absence must stay distinguishable from a declaration: the spec's default is destructive.
	it("leaves annotations absent when the server declares none", async () => {
		mcpMock.responses.set(SERVER_A.url, { tools: [searchTool] });

		const { mapping } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mapping.search.annotations).toBeUndefined();
	});

	it("keeps only the hints the server actually declared", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [{ ...searchTool, annotations: { readOnlyHint: true } }],
		});

		const { mapping } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mapping.search.annotations).toEqual({ readOnlyHint: true });
		expect(mapping.search.annotations).not.toHaveProperty("destructiveHint");
	});

	it("ignores non-boolean hint values rather than reading them as declarations", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [
				{
					...searchTool,
					annotations: { readOnlyHint: "yes", destructiveHint: 0, idempotentHint: true },
				},
			],
		});

		const { mapping } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mapping.search.annotations).toEqual({ idempotentHint: true });
	});

	it("still uses the title annotation as a description fallback", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [{ name: "search", annotations: { title: "Search things", readOnlyHint: true } }],
		});

		const { tools, mapping } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(tools[0].function.description).toBe("Search things");
		expect(mapping.search.annotations).toEqual({ readOnlyHint: true });
	});

	// One tool with an unknown field takes down the whole tools array on strict providers.
	it("keeps annotations out of the tool definition sent to the provider", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [{ ...searchTool, annotations: { readOnlyHint: true } }],
		});

		const { tools } = await getOpenAiToolsForMcp([SERVER_A]);

		expect(tools[0].function).not.toHaveProperty("annotations");
		expect(tools[0]).not.toHaveProperty("annotations");
	});

	it("survives the cache round trip", async () => {
		mcpMock.responses.set(SERVER_A.url, {
			tools: [{ ...searchTool, annotations: { destructiveHint: true } }],
		});

		await getOpenAiToolsForMcp([SERVER_A]);
		const cached = await getOpenAiToolsForMcp([SERVER_A]);

		expect(mcpMock.listToolsCalls).toEqual([SERVER_A.url]);
		expect(cached.mapping.search.annotations).toEqual({ destructiveHint: true });
	});
});

describe("getOpenAiToolsForMcp logging", () => {
	beforeEach(() => {
		resetMcpToolsCache();
		mcpMock.listToolsCalls.length = 0;
		mcpMock.responses.clear();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("never logs the injected Exa key", async () => {
		const debug = vi.spyOn(logger, "debug");
		const warn = vi.spyOn(logger, "warn");
		const ok: McpServerConfig = {
			name: "exa",
			url: "https://mcp.exa.ai/mcp?exaApiKey=exa-secret-key",
		};
		const failing: McpServerConfig = {
			name: "exa-failing",
			url: "https://mcp.exa.ai/mcp?tools=web_search_exa&exaApiKey=exa-secret-key",
		};
		mcpMock.responses.set(ok.url, { tools: [{ name: "search", inputSchema: {} }] });
		mcpMock.responses.set(failing.url, new Error(`listing failed for ${failing.url}`));

		await getOpenAiToolsForMcp([ok, failing]);

		const logged = JSON.stringify(debug.mock.calls);
		expect(logged).toContain("[redacted]");
		expect(logged).not.toContain("exa-secret-key");
		expect(warn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("exa-secret-key");
	});
});
