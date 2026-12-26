import { describe, expect, it, vi } from "vitest";
import { historyCost, windowLimitChars } from "$lib/server/textGeneration/utils/historyWindow";
import { ARTIFACTS_SYSTEM_PROMPT } from "$lib/server/textGeneration/artifacts";

const mocks = vi.hoisted(() => ({
	create: vi.fn(async () => (async function* () {})()),
}));

vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	OpenAI: class {
		chat = { completions: { create: mocks.create } };
		completions = { create: mocks.create };
	},
}));

const { endpointOai } = await import("./endpointOai");

type Sent = { role: string; content: unknown };

async function send(messages: unknown[], preprompt: string, contextLength?: number) {
	const endpoint = await endpointOai({
		type: "openai",
		model: { id: "m", name: "m", parameters: {}, ...(contextLength ? { contextLength } : {}) },
	} as never);
	mocks.create.mockClear();
	await endpoint({ messages, preprompt, locals: undefined } as never);
	const [body] = mocks.create.mock.calls[0] as unknown as [{ messages: Sent[] }];
	return body.messages;
}

const message = (from: string, content: string, id: string) => ({ from, content, id });

describe("chat completions system prompt (#2843)", () => {
	it("sends a stored copy of the preprompt only once", async () => {
		const sent = await send(
			[message("system", "Always reply in French.", "s"), message("user", "Hello", "u")],
			"Always reply in French."
		);
		expect(sent).toEqual([
			{ role: "system", content: "Always reply in French." },
			{ role: "user", content: "Hello" },
		]);
	});

	it("sends the resolved preprompt once when the artifacts instructions are added", async () => {
		const resolved = "Always reply in French.\n\n" + ARTIFACTS_SYSTEM_PROMPT;
		const sent = await send(
			[message("system", "Always reply in French.", "s"), message("user", "Hello", "u")],
			resolved
		);
		expect(sent[0]).toEqual({ role: "system", content: resolved });
		expect(sent).toHaveLength(2);
	});

	it("still composes the preprompt with a different leading system message", async () => {
		const sent = await send(
			[message("system", "Answer as a pirate.", "s"), message("user", "Hello", "u")],
			"Be brief."
		);
		expect(sent[0]).toEqual({ role: "system", content: "Be brief.\n\nAnswer as a pirate." });
	});

	it("adds the preprompt when the history has no leading system message", async () => {
		const sent = await send([message("user", "Hello", "u")], "Be brief.");
		expect(sent[0]).toEqual({ role: "system", content: "Be brief." });
	});

	// Codex review on #2848: the root system message has to stay in the history while
	// it is fitted to the context window, otherwise a large preprompt is only covered
	// by the fixed overhead allowance and the request can exceed the window.
	it("keeps a large preprompt inside the context window when the history is long", async () => {
		const preprompt = "p".repeat(36000);
		const history = [
			message("system", preprompt, "s"),
			...Array.from({ length: 50 }, (_, i) =>
				message(i % 2 === 0 ? "user" : "assistant", "[" + i + "]" + "x".repeat(999), "m" + i)
			),
		];
		const sent = await send(history, preprompt, 32768);
		const limit = windowLimitChars(32768, undefined);
		expect(limit).toBe(86016);
		expect(historyCost(sent)).toBeLessThanOrEqual(limit);
		expect(sent[0]).toEqual({ role: "system", content: preprompt });
		expect(sent.filter((m) => m.role === "system")).toHaveLength(1);
	});
});
