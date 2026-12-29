import { afterEach, describe, expect, it, vi } from "vitest";

const catalog = (entry: Record<string, unknown>) =>
	Response.json({ data: [{ id: "test-model", ...entry }] });

async function supportsTools(entry: Record<string, unknown>) {
	vi.resetModules();
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => catalog(entry))
	);
	const { models } = await import("./models");
	return models[0].supportsTools;
}

describe("tool support discovered from /models", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("reads tools from supported_parameters, as OpenRouter lists it", async () => {
		expect(await supportsTools({ supported_parameters: ["temperature", "tools"] })).toBe(true);
	});

	it("stays off when supported_parameters does not list tools", async () => {
		expect(await supportsTools({ supported_parameters: ["temperature"] })).toBe(false);
	});

	it("keeps loading the model when supported_parameters is null", async () => {
		expect(await supportsTools({ supported_parameters: null })).toBe(false);
	});

	it("keeps loading the model when supported_parameters is malformed", async () => {
		expect(await supportsTools({ supported_parameters: "tools" })).toBe(false);
	});

	it("still reads supports_tools from the HF router's providers", async () => {
		expect(await supportsTools({ providers: [{ supports_tools: true }] })).toBe(true);
	});
});
