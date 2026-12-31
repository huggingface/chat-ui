import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ObjectId } from "mongodb";
import {
	MessageToolUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { ML_ASSISTANT_MIN_COMPLETION_TOKENS } from "$lib/constants/mlAssistant";
import { RETRY_BACKOFF_MS } from "$lib/server/textGeneration/utils/upstreamRetry";
import { APIConnectionError, BadRequestError } from "openai";
import type { McpFlowResult, RunMcpFlowContext } from "./runMcpFlow";
import { escapeThinkTags, unescapeThinkTags } from "$lib/utils/escapeThinkTags";

// ---------------------------------------------------------------------------
// Harness
//
// runMcpFlow reaches a long way out — the router, the MCP registry, the OpenAI
// SDK, tool execution — so nothing in it was reachable from a test. Everything
// below stubs those edges and leaves the flow itself real, so a test can script
// what the upstream returns and assert on what the flow does with it.
//
// The `vi.mock` calls have to live in the spec file (they are hoisted per
// module), so extracting this into a fixture would only move the builders.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	executeToolCalls: vi.fn(),
	getAbortTime: vi.fn(() => undefined as number | undefined),
	// Mutable so a test can strip the MCP tools.
	mcpTools: [{ type: "function", function: { name: "do_thing" } }] as Array<{
		type: string;
		function: { name: string };
	}>,
	servers: [{ name: "hf", url: "https://example.test/mcp" }] as Array<{
		name: string;
		url: string;
	}>,
	mapping: { do_thing: { fnName: "do_thing", server: "hf", tool: "do_thing" } } as Record<
		string,
		{ fnName: string; server: string; tool: string }
	>,
	unlistedServers: [] as string[],
	loadSessionJobLabels: vi.fn(async () => ({
		session: "0123456789abcdef",
		ownJobs: new Map<string, string | undefined>(),
	})),
	listMlServices: vi.fn(async (): Promise<unknown[]> => []),
	listMlArtefacts: vi.fn(async (): Promise<unknown[]> => []),
	listMlFiles: vi.fn(async (): Promise<unknown[]> => []),
	listOpenReviews: vi.fn(async (): Promise<unknown[]> => []),
	markServicesReported: vi.fn(async () => undefined),
	pendingHarnessEvent: vi.fn<(conversationId: unknown, afterToolUuid: string) => Promise<unknown>>(
		async () => undefined
	),
	markHarnessEventDelivered: vi.fn(async () => undefined),
	hasQueuedInputs: vi.fn(async (_conversationId: unknown) => true),
	takeQueuedInputs: vi.fn<
		(conversationId: unknown, messageId: string, afterToolUuid: string) => Promise<unknown>
	>(async () => undefined),
	prepareHistory: vi.fn(),
	/** what the flow built its client with, its fetch included */
	clientOptions: undefined as { fetch?: typeof fetch } | undefined,
	/** the model Omni resolves to, when a test routes through it */
	routedTarget: undefined as unknown,
}));

type HistoryOptionsArg = { attachments?: "budget" | "minimal" };

const plainHistory = async (messages: Array<{ from: string; content: string }>) => ({
	messages: messages.map((m) => ({ role: m.from, content: m.content })),
	attachments: { newest: messages.length - 1, texts: [], images: [] },
});

// The gate itself is real; only the build flag behind it is forced on.
vi.mock("$lib/utils/mlAssistantFlag", () => ({ ML_ASSISTANT_MODE: true }));

// Only the client is stubbed. The SDK's error classes stay real: the retry
// predicate identifies a dead connection by class, so a mocked-away
// APIConnectionError would make every upstream failure unrecognizable.
vi.mock("openai", async (importOriginal) => ({
	...(await importOriginal<typeof import("openai")>()),
	OpenAI: class {
		chat = { completions: { create: mocks.create } };
		constructor(options: { fetch?: typeof fetch }) {
			mocks.clientOptions = options;
		}
	},
}));

vi.mock("$lib/server/config", () => ({
	config: {
		OPENAI_BASE_URL: "https://router.test/v1",
		OPENAI_API_KEY: "sk-test",
		HF_TOKEN: "",
		MCP_FORWARD_HF_USER_TOKEN: "false",
		EXA_API_KEY: "",
		USE_USER_TOKEN: "false",
		isHuggingChat: false,
	},
}));

vi.mock("$lib/server/mcp/registry", () => ({
	getMcpServers: () => mocks.servers,
}));

vi.mock("$lib/server/urlSafety", () => ({ isValidUrl: () => true }));

vi.mock("$lib/server/mcp/tools", () => ({
	getOpenAiToolsForMcp: async (servers: unknown[]) =>
		servers.length === 0
			? { tools: [], mapping: {}, failed: [] }
			: {
					tools: mocks.mcpTools,
					mapping: mocks.mapping,
					failed: mocks.unlistedServers,
				},
}));

vi.mock("./routerResolution", () => ({
	resolveRouterTarget: async ({ model }: { model: unknown }) => ({
		runMcp: true,
		targetModel: mocks.routedTarget ?? model,
	}),
}));

vi.mock("./toolInvocation", async (importOriginal) => ({
	withRewrittenArguments: (await importOriginal<typeof import("./toolInvocation")>())
		.withRewrittenArguments,
	executeToolCalls: mocks.executeToolCalls,
}));
vi.mock("$lib/server/mlRegistry/sessionLabel", () => ({
	loadSessionJobLabels: mocks.loadSessionJobLabels,
}));

vi.mock("$lib/server/textGeneration/utils/prepareFiles", () => ({
	prepareHistory: mocks.prepareHistory,
}));

vi.mock("$lib/server/endpoints/images", () => ({ makeImageProcessor: () => () => undefined }));
vi.mock("./fileRefs", () => ({ buildImageRefResolver: () => undefined }));
vi.mock("$lib/server/logger", () => ({
	logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("$lib/server/abortedGenerations", () => ({
	AbortedGenerations: { getInstance: () => ({ getAbortTime: mocks.getAbortTime }) },
}));
vi.mock("$lib/server/mlRegistry/store", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/mlRegistry/store")>()),
	listMlServices: mocks.listMlServices,
	listMlArtefacts: mocks.listMlArtefacts,
	markServicesReported: mocks.markServicesReported,
}));
vi.mock("$lib/server/mlRegistry/midTurn", () => ({
	pendingHarnessEvent: mocks.pendingHarnessEvent,
	markHarnessEventDelivered: mocks.markHarnessEventDelivered,
}));
vi.mock("$lib/server/queuedInputs/deliver", () => ({
	takeQueuedInputs: mocks.takeQueuedInputs,
}));
vi.mock("$lib/server/queuedInputs/store", () => ({
	hasQueuedInputs: mocks.hasQueuedInputs,
}));
vi.mock("$lib/server/mlFiles/store", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/mlFiles/store")>()),
	listMlFiles: mocks.listMlFiles,
}));
vi.mock("$lib/server/mlReviews/store", async (importOriginal) => ({
	...(await importOriginal<typeof import("$lib/server/mlReviews/store")>()),
	listOpenReviews: mocks.listOpenReviews,
}));

const { runMcpFlow } = await import("./runMcpFlow");
const { toToolCallId } = await import("../utils/toolCallId");
const { config } = await import("$lib/server/config");

type ScriptedCall = { id?: string; name?: string; arguments: string };

/** One upstream completion: what it streams back, and how it ended. */
type Round = {
	content?: string;
	reasoning?: string;
	toolCalls?: ScriptedCall[];
	/**
	 * Raw delta objects, yielded verbatim before the finish chunk, for rounds
	 * where the ORDER of reasoning/content/tool_calls matters. Overrides the
	 * three fields above.
	 */
	deltas?: Array<Record<string, unknown>>;
	/** Defaults to "tool_calls" when the round emits calls, else "stop". */
	finishReason?: string;
	/** Throw instead of returning a stream, to script an upstream failure. */
	error?: Error;
};

function chunk(choice: Record<string, unknown>) {
	return { choices: [choice] };
}

function streamFor(round: Round) {
	if (round.deltas) {
		const deltas = round.deltas;
		return (async function* () {
			for (const delta of deltas) yield chunk({ delta });
			yield chunk({ delta: {}, finish_reason: round.finishReason ?? "stop" });
		})();
	}
	return (async function* () {
		if (round.reasoning) yield chunk({ delta: { reasoning: round.reasoning } });
		if (round.content) yield chunk({ delta: { content: round.content } });
		for (const [index, call] of (round.toolCalls ?? []).entries()) {
			yield chunk({
				delta: {
					tool_calls: [
						{ index, id: call.id, function: { name: call.name, arguments: call.arguments } },
					],
				},
			});
		}
		yield chunk({
			delta: {},
			finish_reason: round.finishReason ?? (round.toolCalls?.length ? "tool_calls" : "stop"),
		});
	})();
}

/** Queue the upstream responses, in order. A missing round means the flow looped further than scripted. */
function scriptRounds(rounds: Round[]) {
	let next = 0;
	mocks.create.mockImplementation(async () => {
		const round = rounds[next++];
		if (!round) throw new Error(`upstream called ${next} times but only ${rounds.length} scripted`);
		if (round.error) throw round.error;
		return streamFor(round);
	});
}

/** Make every scripted tool call resolve with `output`. */
function scriptToolResults(output = "tool ok") {
	mocks.executeToolCalls.mockImplementation(async function* ({
		calls,
		hasQueuedInput,
	}: {
		calls: Array<{ id: string; name: string; uuid?: string }>;
		hasQueuedInput?: () => Promise<boolean>;
	}) {
		for (const call of calls) {
			yield {
				type: "update",
				update: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Call,
					uuid: call.uuid ?? call.id,
					call: { name: call.name, parameters: {} },
				},
			};
		}
		await hasQueuedInput?.();
		yield {
			type: "complete",
			summary: {
				toolMessages: calls.map((call) => ({
					role: "tool" as const,
					tool_call_id: call.id,
					content: output,
				})),
				toolRuns: calls.map((call) => ({ name: call.name, parameters: {}, output })),
			},
		};
	});
}

function context(): RunMcpFlowContext & { abortSignal?: AbortSignal } {
	return {
		model: { id: "test/model", name: "test/model", supportsTools: true, parameters: {} },
		conv: { _id: new ObjectId() },
		messages: [{ from: "user", content: "hello" }],
		locals: {},
	} as unknown as RunMcpFlowContext;
}

/** Drive the flow to completion, collecting what it yielded and what it returned. */
async function runFlow(overrides: Partial<Parameters<typeof runMcpFlow>[0]> = {}) {
	const updates: MessageUpdate[] = [];
	const generator = runMcpFlow({ ...context(), ...overrides } as Parameters<typeof runMcpFlow>[0]);
	let step = await generator.next();
	while (!step.done) {
		updates.push(step.value);
		step = await generator.next();
	}
	return { updates, result: step.value as McpFlowResult };
}

/** The calls the flow handed to the tools on the nth dispatch, with the ids it sends. */
function dispatched(n = 0): Array<{ id: string; uuid: string; providerId: string }> {
	return mocks.executeToolCalls.mock.calls[n][0].calls;
}

/** The messages sent on the nth upstream request (0-indexed). */
function requestMessages(n: number): ChatCompletionMessageParam[] {
	return mocks.create.mock.calls[n][0].messages;
}

function streamedText(updates: MessageUpdate[]) {
	return updates
		.filter((u) => u.type === MessageUpdateType.Stream)
		.map((u) => (u.type === MessageUpdateType.Stream ? u.token : ""))
		.join("");
}

function finalAnswer(updates: MessageUpdate[]) {
	const answer = updates.find((u) => u.type === MessageUpdateType.FinalAnswer);
	return answer?.type === MessageUpdateType.FinalAnswer ? answer.text : undefined;
}

beforeEach(() => {
	mocks.create.mockReset();
	mocks.executeToolCalls.mockReset();
	mocks.getAbortTime.mockReset();
	mocks.mcpTools = [{ type: "function", function: { name: "do_thing" } }];
	mocks.servers = [{ name: "hf", url: "https://example.test/mcp" }];
	mocks.mapping = { do_thing: { fnName: "do_thing", server: "hf", tool: "do_thing" } };
	mocks.unlistedServers = [];
	mocks.loadSessionJobLabels.mockClear();
	mocks.getAbortTime.mockReturnValue(undefined);
	for (const list of [
		mocks.listMlServices,
		mocks.listMlArtefacts,
		mocks.listMlFiles,
		mocks.listOpenReviews,
	]) {
		list.mockReset();
		list.mockResolvedValue([]);
	}
	mocks.markServicesReported.mockReset();
	mocks.markServicesReported.mockResolvedValue(undefined);
	mocks.pendingHarnessEvent.mockReset();
	mocks.pendingHarnessEvent.mockResolvedValue(undefined);
	mocks.markHarnessEventDelivered.mockReset();
	mocks.markHarnessEventDelivered.mockResolvedValue(undefined);
	mocks.hasQueuedInputs.mockClear();
	mocks.takeQueuedInputs.mockReset();
	mocks.takeQueuedInputs.mockResolvedValue(undefined);
	mocks.prepareHistory.mockReset();
	mocks.prepareHistory.mockImplementation(plainHistory);
	scriptToolResults();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runMcpFlow", () => {
	it("answers directly when the model calls no tools", async () => {
		scriptRounds([{ content: "the answer" }]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(streamedText(updates)).toBe("the answer");
		expect(finalAnswer(updates)).toBe("the answer");
		expect(mocks.executeToolCalls).not.toHaveBeenCalled();
	});

	it("runs a tool and feeds its result back for the follow-up answer", async () => {
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: '{"a":1}' }] },
			{ content: "done" },
		]);
		scriptToolResults("the tool output");

		const { result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.executeToolCalls).toHaveBeenCalledTimes(1);
		// The call the model made has to reach the tool intact...
		const [call] = dispatched();
		expect(call).toMatchObject({ name: "do_thing", arguments: '{"a":1}', providerId: "call_1" });
		// ...under the id replay derives from the same uuid on later turns, so the
		// round is sent with the same bytes then and the provider's cache still holds.
		expect(call.id).toBe(toToolCallId(call.uuid, new Set()));

		// ...and the follow-up has to carry the assistant's tool_calls *and* the matching
		// results. An assistant message without its tool_calls leaves the tool messages
		// orphaned, which providers reject outright.
		const followUp = requestMessages(1);
		expect(followUp.at(-2)).toMatchObject({
			role: "assistant",
			tool_calls: [
				{ id: call.id, type: "function", function: { name: "do_thing", arguments: '{"a":1}' } },
			],
		});
		expect(followUp.at(-1)).toEqual({
			role: "tool",
			tool_call_id: call.id,
			content: "the tool output",
		});
	});
});

describe("runMcpFlow think-tag balance across tool rounds", () => {
	const toolCallDelta = {
		tool_calls: [{ index: 0, id: "call_1", function: { name: "do_thing", arguments: "{}" } }],
	};
	const thinkBalance = (text: string) =>
		(text.match(/<think>/g)?.length ?? 0) - (text.match(/<\/think>/g)?.length ?? 0);

	it("still closes a streamed think block when content arrives after tool-call deltas", async () => {
		// Reasoning streams (client sees "<think>…"), tool-call deltas mute the
		// stream, and only then does the content delta close the block. The closer
		// must still reach the client, or it renders that reasoning as streaming —
		// and re-expands it — for the rest of the turn.
		scriptRounds([
			{
				deltas: [{ reasoning: "planning the call" }, toolCallDelta, { content: "Calling now." }],
				finishReason: "tool_calls",
			},
			{ content: "done" },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		const streamed = streamedText(updates);
		expect(streamed).toContain("<think>planning the call");
		expect(thinkBalance(streamed)).toBe(0);
	});

	it("closes a streamed think block that tool-call deltas leave open", async () => {
		scriptRounds([
			{
				deltas: [{ reasoning: "planning the call" }, toolCallDelta],
				finishReason: "tool_calls",
			},
			{ content: "done" },
		]);

		const { updates } = await runFlow();

		expect(thinkBalance(streamedText(updates))).toBe(0);
	});

	it("streams no stray closer when the opener was never streamed", async () => {
		// Content streams first, then tool-call deltas mute the stream, then
		// reasoning opens a think block the client never saw. A bare "</think>"
		// would render as literal text.
		scriptRounds([
			{
				deltas: [{ content: "Calling now." }, toolCallDelta, { reasoning: "post-call thoughts" }],
				finishReason: "tool_calls",
			},
			{ content: "done" },
		]);

		const { updates } = await runFlow();

		expect(streamedText(updates)).not.toContain("</think>");
	});
});

describe("runMcpFlow truncated tool calls", () => {
	it("retries with an assistant turn when a tool-only round is cut off", async () => {
		scriptRounds([
			{
				toolCalls: [{ id: "call_1", name: "do_thing", arguments: '{"content":"import tor' }],
				finishReason: "length",
			},
			{ content: "smaller answer" },
		]);

		const { result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.executeToolCalls).not.toHaveBeenCalled();

		// A tool-only round leaves no prose, so without a synthesized assistant turn the
		// nudge would be a second consecutive user message and strict providers 400.
		const retry = requestMessages(1);
		expect(retry.at(-2)?.role).toBe("assistant");
		// Empty content next to no tool_calls is itself rejected by some backends.
		expect(String(retry.at(-2)?.content ?? "")).not.toHaveLength(0);
		expect(retry.at(-1)?.role).toBe("user");
		expect(String(retry.at(-1)?.content)).toContain("output limit");
	});

	it("runs a complete tool call even when the round hit the output limit", async () => {
		scriptRounds([
			{
				toolCalls: [{ id: "call_1", name: "do_thing", arguments: '{"a":1}' }],
				finishReason: "length",
			},
			{ content: "done" },
		]);

		const { result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.executeToolCalls).toHaveBeenCalledTimes(1);
		expect(dispatched()).toEqual([
			expect.objectContaining({ name: "do_thing", arguments: '{"a":1}', providerId: "call_1" }),
		]);
	});

	it("gives up and answers after repeated truncation instead of hanging on", async () => {
		const cutOff: Round = {
			toolCalls: [{ id: "call_1", name: "do_thing", arguments: '{"content":"import tor' }],
			finishReason: "length",
		};
		scriptRounds([cutOff, cutOff, cutOff]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.executeToolCalls).not.toHaveBeenCalled();
		expect(mocks.create).toHaveBeenCalledTimes(3);
		expect(finalAnswer(updates)).toContain("output limit");
	});
});

describe("runMcpFlow transient upstream failures", () => {
	// Scripts `upstream` for the first round and a clean answer for the second,
	// then drives the backoff sleep to completion.
	const runAbsorbing = async (upstream: Error) => {
		// Fake only the timer pair the backoff sleep uses: the flow crosses real
		// async boundaries (dynamic import, mocked promises) before it ever
		// schedules the sleep, and a blanket fake would starve those of event-loop
		// turns.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			scriptRounds([{ error: upstream }, { content: "the answer" }]);

			const pending = runFlow();
			let settled = false;
			const flagSettled = () => {
				settled = true;
			};
			void pending.then(flagSettled, flagSettled);
			// The backoff sleep is the only fake-timer client here, so its
			// registration — not a wall-clock budget — is the signal to advance the
			// clock. A fixed number of advance/yield rounds can be exhausted before a
			// slow runner even reaches the sleep, leaving its timer to hang forever.
			// A flow that settles without a timer let the failure escape; fall
			// through and let the assertions name that.
			while (!settled && vi.getTimerCount() === 0) {
				await new Promise((resolve) => setImmediate(resolve));
			}
			if (vi.getTimerCount() > 0) {
				await vi.advanceTimersByTimeAsync(RETRY_BACKOFF_MS[0]);
			}
			return await pending;
		} finally {
			vi.useRealTimers();
		}
	};

	it("absorbs a router 429 with backoff instead of failing a turn mid-flight", async () => {
		const { updates, result } = await runAbsorbing(
			Object.assign(new Error('429 "Rate limit exceeded"'), { status: 429 })
		);

		expect(result).toBe("completed");
		expect(finalAnswer(updates)).toBe("the answer");
		expect(mocks.create).toHaveBeenCalledTimes(2);
	});

	it("absorbs a 503 from a router with no backend ready", async () => {
		// The failure that ended two turns of a six-hour run: the same request
		// succeeds unchanged seconds later, so surfacing it discards the turn.
		const { updates, result } = await runAbsorbing(
			Object.assign(new Error("503 no available server"), { status: 503 })
		);

		expect(result).toBe("completed");
		expect(finalAnswer(updates)).toBe("the answer");
		expect(mocks.create).toHaveBeenCalledTimes(2);
	});

	it("absorbs a connection that never reached the router", async () => {
		// A DNS blip on the machine running chat-ui arrives as APIConnectionError,
		// with no status to match on.
		const { updates, result } = await runAbsorbing(
			new APIConnectionError({ message: "Connection error." })
		);

		expect(result).toBe("completed");
		expect(finalAnswer(updates)).toBe("the answer");
		expect(mocks.create).toHaveBeenCalledTimes(2);
	});

	it("still surfaces a failure that a retry cannot fix", async () => {
		scriptRounds([{ error: Object.assign(new Error("400 bad request"), { status: 400 }) }]);
		const { result } = await runFlow();
		// Fails before any output: the flow falls back rather than erroring the turn.
		expect(result).toBe("not_applicable");
		expect(mocks.create).toHaveBeenCalledTimes(1);
	});
});

describe("runMcpFlow answers cut by the output limit", () => {
	it("retries once when the final answer dies mid-reasoning instead of finalizing the half-thought", async () => {
		scriptRounds([
			{ reasoning: "the method is defined as", finishReason: "length" },
			{ content: "the recovered answer" },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(finalAnswer(updates)).toBe("the recovered answer");
		const retry = requestMessages(1);
		// Reasoning-only rounds leave no prose; the synthesized assistant turn keeps
		// the nudge from being a second consecutive user message.
		expect(retry.at(-2)?.role).toBe("assistant");
		expect(String(retry.at(-2)?.content ?? "")).not.toHaveLength(0);
		expect(String(retry.at(-1)?.content)).toContain("output limit");
	});

	it("finalizes as interrupted when the retry is cut too", async () => {
		scriptRounds([
			{ reasoning: "first half-thought", finishReason: "length" },
			{ reasoning: "second half-thought", finishReason: "length" },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		const answer = updates.find((u) => u.type === MessageUpdateType.FinalAnswer);
		expect(answer?.type === MessageUpdateType.FinalAnswer && answer.interrupted).toBe(true);
	});

	// A stream that dies mid-<think> ends with "stop" (or nothing), not "length" —
	// the failure is the same think-only non-answer and gets the same retry.
	it("retries a think-only answer even without a length signal", async () => {
		scriptRounds([{ reasoning: "half a thought" }, { content: "the recovered answer" }]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(finalAnswer(updates)).toBe("the recovered answer");
		const retry = requestMessages(1);
		expect(retry.at(-2)?.role).toBe("assistant");
		expect(String(retry.at(-1)?.content)).toContain("internal reasoning");
	});

	it("finalizes a repeated think-only answer as interrupted", async () => {
		scriptRounds([{ reasoning: "half a thought" }, { reasoning: "another half-thought" }]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		const answer = updates.find((u) => u.type === MessageUpdateType.FinalAnswer);
		expect(answer?.type === MessageUpdateType.FinalAnswer && answer.interrupted).toBe(true);
	});
});

describe("runMcpFlow termination", () => {
	it("finalizes instead of reporting it never ran when the tool rounds run out", async () => {
		const toolRound: Round = {
			toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }],
		};
		scriptRounds(Array.from({ length: 10 }, () => toolRound));

		const { updates, result } = await runFlow();

		// "not_applicable" would make the caller re-run the turn with no tools and
		// discard all ten rounds of work.
		expect(result).toBe("exhausted");
		expect(mocks.create).toHaveBeenCalledTimes(10);
		expect(finalAnswer(updates)).toBeDefined();
	});

	it("falls back when it fails before showing anything", async () => {
		scriptRounds([{ error: new Error("upstream down") }]);

		const { result } = await runFlow();

		expect(result).toBe("not_applicable");
	});

	it("rethrows a failure that happens after output was streamed", async () => {
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ error: new Error("upstream died mid-run") },
		]);

		await expect(runFlow()).rejects.toThrow("upstream died mid-run");
	});
});

describe("runMcpFlow in-loop reasoning echo", () => {
	/** The assistant turn carrying this round's tool_calls, as sent upstream. */
	function toolCallMessage(n: number) {
		return requestMessages(n).find(
			(m) => m.role === "assistant" && "tool_calls" in m && m.tool_calls
		) as (ChatCompletionMessageParam & { reasoning_content?: string }) | undefined;
	}

	const withReasoning = () => {
		scriptRounds([
			{
				reasoning: "I need the tool.",
				toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }],
			},
			{ content: "done" },
		]);
	};

	it("echoes the round's reasoning back by default", async () => {
		withReasoning();

		await runFlow();

		expect(toolCallMessage(1)?.reasoning_content).toBe("I need the tool.");
	});

	it("escapes literal think tags everywhere but the echo", async () => {
		const reasoning = "Qwen3 skips thinking after <think></think>, so <";
		scriptRounds([
			{
				deltas: [
					{ reasoning: "Qwen3 skips thinking after <thi" },
					{ reasoning: "nk></think>, so <" },
					{ content: "Checking." },
					{
						tool_calls: [
							{ index: 0, id: "call_1", function: { name: "do_thing", arguments: "{}" } },
						],
					},
				],
				finishReason: "tool_calls",
			},
			{ content: "done" },
		]);

		const { updates } = await runFlow();

		const streamed = streamedText(updates);
		expect(streamed.match(/<\/?think>/g)).toEqual(["<think>", "</think>"]);
		expect(unescapeThinkTags(streamed)).toContain(`<think>${reasoning}</think>Checking.`);
		// stored like content, so the turn still converts to the rounds shape
		const stored = mocks.executeToolCalls.mock.calls[0][0].roundReasoning;
		expect(stored).toBe(escapeThinkTags(reasoning));
		expect(toolCallMessage(1)?.reasoning_content).toBe(reasoning);
	});

	it("omits reasoning_content for a blocklisted model", async () => {
		// Not cosmetic: this family's provider rejects the field outright rather
		// than ignoring it —
		//   400 messages.2.assistant.reasoning_content: property ... is unsupported
		// — which would end the conversation mid-tool-loop. Emitting a trace and
		// accepting one back are different capabilities, and only the blocklist
		// knows the difference.
		withReasoning();

		await runFlow({
			model: { ...context().model, id: "google/gemma-4-31B-it", preservesReasoning: false },
		} as Partial<Parameters<typeof runMcpFlow>[0]>);

		const message = toolCallMessage(1);
		expect(message).toBeDefined();
		expect(message && "reasoning_content" in message).toBe(false);
	});

	it("honours a user override that turns reasoning on for a blocklisted model", async () => {
		withReasoning();

		await runFlow({
			reasoningOverride: true,
			model: { ...context().model, preservesReasoning: false },
		} as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(toolCallMessage(1)?.reasoning_content).toBe("I need the tool.");
	});

	it("honours a user override that turns reasoning off", async () => {
		withReasoning();

		await runFlow({ reasoningOverride: false } as Partial<Parameters<typeof runMcpFlow>[0]>);

		const message = toolCallMessage(1);
		expect(message && "reasoning_content" in message).toBe(false);
	});
});

describe("runMcpFlow offering the question tool", () => {
	const toolNames = () =>
		(
			(mocks.create.mock.calls[0]?.[0] as { tools?: Array<{ function: { name: string } }> })
				?.tools ?? []
		).map((t) => t.function.name);

	const inMlMode = { conv: { _id: new ObjectId(), mlAssistant: true } } as unknown as Parameters<
		typeof runMcpFlow
	>[0];

	it("offers it alongside the MCP tools in ML Assistant mode", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMlMode);
		expect(toolNames()).toContain("ask_user_question");
	});

	it("withholds it from a conversation outside the mode", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow();
		expect(toolNames()).toEqual(["do_thing"]);
	});

	it("engages the flow with builtin tools alone when MCP listing yields nothing", async () => {
		mocks.mcpTools = [];
		scriptRounds([{ content: "the answer" }]);
		const { result } = await runFlow(inMlMode);
		expect(result).toBe("completed");
		expect(toolNames()).toEqual([
			"ask_user_question",
			"request_review",
			"update_plan",
			"wait",
			"research",
			"sandbox_task",
			"check_job",
			"check_space",
			"create_trackio",
			"read_trackio",
			"open_paper",
			"read_paper",
			"create_workflow",
			"write_file",
			"edit_file",
			"read_file",
			"import_file",
		]);
	});

	it("still skips the flow outside the mode when no MCP server is selected", async () => {
		mocks.servers = [];
		const { result } = await runFlow();
		expect(result).toBe("not_applicable");
		expect(mocks.create).not.toHaveBeenCalled();
	});
});

describe("runMcpFlow when a tool listing failed", () => {
	const inMlMode = { conv: { _id: new ObjectId(), mlAssistant: true } } as unknown as Parameters<
		typeof runMcpFlow
	>[0];
	const sent = () => JSON.stringify(requestMessages(0));

	it("tells the model in ML Assistant mode that the Hub tools failed to load", async () => {
		mocks.unlistedServers = ["Hugging Face"];
		scriptRounds([{ content: "the answer" }]);

		const { result } = await runFlow(inMlMode);

		expect(result).toBe("completed");
		const last = requestMessages(0).at(-1);
		expect(last?.role).toBe("user");
		expect(JSON.stringify(last)).toContain("Hub tools unavailable");
	});

	it("says nothing in the mode when the Hub server listed its tools", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMlMode);
		expect(sent()).not.toContain("Hub tools unavailable");
	});

	it("says nothing in the mode when only another server failed", async () => {
		mocks.unlistedServers = ["hf"];
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMlMode);
		expect(sent()).not.toContain("Hub tools unavailable");
	});

	it("says nothing outside the mode", async () => {
		mocks.servers = [{ name: "Hugging Face", url: "https://huggingface.co/mcp?login" }];
		mocks.unlistedServers = ["Hugging Face"];
		scriptRounds([{ content: "the answer" }]);
		await runFlow();
		expect(sent()).not.toContain("Hub tools unavailable");
	});
});

describe("runMcpFlow offering the plan tool", () => {
	const toolNames = () =>
		(
			(mocks.create.mock.calls[0]?.[0] as { tools?: Array<{ function: { name: string } }> })
				?.tools ?? []
		).map((t) => t.function.name);

	const mlConv = (extra: Record<string, unknown> = {}) =>
		({ _id: new ObjectId(), mlAssistant: true, messages: [], ...extra }) as unknown as Parameters<
			typeof runMcpFlow
		>[0]["conv"];

	it("offers it in ML Assistant mode and nowhere else", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);
		expect(toolNames()).toContain("update_plan");

		mocks.create.mockClear();
		scriptRounds([{ content: "the answer" }]);
		await runFlow();
		expect(toolNames()).not.toContain("update_plan");
	});

	it("drops an MCP tool shadowed by a builtin name", async () => {
		mocks.mcpTools = [
			{ type: "function", function: { name: "do_thing" } },
			{ type: "function", function: { name: "update_plan" } },
		];
		scriptRounds([{ content: "the answer" }]);
		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);
		expect(toolNames().filter((name) => name === "update_plan")).toHaveLength(1);
	});

	it("injects the current plan at the tail of the last user message", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow({
			conv: mlConv({
				plan: {
					goal: "Ship the feature",
					steps: [{ step: "write it", status: "in_progress" }],
					version: 2,
					updatedAt: new Date(),
				},
			}),
		} as Partial<Parameters<typeof runMcpFlow>[0]>);

		const lastUser = requestMessages(0).findLast((m) => m.role === "user");
		expect(String(lastUser?.content)).toContain("hello");
		expect(String(lastUser?.content)).toContain("CURRENT PLAN");
		expect(String(lastUser?.content)).toContain("PLAN (v2 — 0/1 done)");
	});

	it("does not inject a stale plan when the tool is not offered", async () => {
		// A plan block that says "revise it with update_plan" must never appear
		// without the tool it names — here, outside ML Assistant mode.
		scriptRounds([{ content: "the answer" }]);
		await runFlow({
			conv: {
				_id: new ObjectId(),
				messages: [],
				plan: {
					goal: "Ship the feature",
					steps: [{ step: "write it", status: "pending" }],
					version: 1,
					updatedAt: new Date(),
				},
			},
		} as unknown as Partial<Parameters<typeof runMcpFlow>[0]>);

		const lastUser = requestMessages(0).findLast((m) => m.role === "user");
		expect(String(lastUser?.content)).not.toContain("CURRENT PLAN");
	});
});

describe("runMcpFlow under the ML Assistant preset", () => {
	const inMlMode = { conv: { _id: new ObjectId(), mlAssistant: true } } as unknown as Parameters<
		typeof runMcpFlow
	>[0];

	const systemPrompt = (n = 0) => String(requestMessages(n)[0]?.content ?? "");

	it("sends the preset's tool preprompt instead of the generic one", async () => {
		// Both in one message is a contradiction: the generic text names writing
		// code as a case to answer without tools, which is what the preset exists
		// to overrule.
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMlMode);

		expect(systemPrompt()).toContain("USING TOOLS:");
		expect(systemPrompt()).not.toContain("Do NOT call a tool unless");
	});

	it("leaves a conversation outside the mode on the generic tool preprompt", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow();
		expect(systemPrompt()).toContain("Do NOT call a tool unless");
		expect(systemPrompt()).not.toContain("USING TOOLS:");
	});

	it("floors the completion budget so reasoning turns are not cut mid-think", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMlMode);
		expect(mocks.create.mock.calls[0][0].max_tokens).toBe(ML_ASSISTANT_MIN_COMPLETION_TOKENS);
	});

	it("clamps the completion floor to half a small model window", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow({
			...inMlMode,
			model: {
				id: "small/model",
				name: "small/model",
				supportsTools: true,
				parameters: {},
				contextLength: 16_384,
			},
		} as unknown as Parameters<typeof runMcpFlow>[0]);
		expect(mocks.create.mock.calls[0][0].max_tokens).toBe(8_192);
	});

	it("leaves the catalog completion budget alone outside the mode", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow();
		expect(mocks.create.mock.calls[0][0].max_tokens).toBeUndefined();
	});

	it("keeps working past the round budget an ordinary conversation stops at", async () => {
		const toolRound: Round = { toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] };
		scriptRounds([...Array.from({ length: 11 }, () => toolRound), { content: "done" }]);

		const { result } = await runFlow(inMlMode);

		// Grounding ids, auditing a dataset and submitting a job is more than ten
		// rounds on its own; the generic budget ends the turn mid-task.
		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(12);
	});

	it("still stops, at the preset's own budget", async () => {
		const toolRound: Round = { toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] };
		scriptRounds(Array.from({ length: 100 }, () => toolRound));

		const { result } = await runFlow(inMlMode);

		expect(result).toBe("exhausted");
		expect(mocks.create).toHaveBeenCalledTimes(100);
	});
});

describe("runMcpFlow session state block", () => {
	const mlConv = () =>
		({ _id: new ObjectId(), mlAssistant: true }) as unknown as Parameters<
			typeof runMcpFlow
		>[0]["conv"];

	const job = (stage: string) => ({
		_id: new ObjectId(),
		conversationId: new ObjectId(),
		kind: "job",
		jobId: "0123456789abcdef01234567",
		namespace: "ns",
		name: "sft-smoke",
		stage,
		origin: "dispatched",
		hubUrl: "https://huggingface.co/jobs/ns/0123456789abcdef01234567",
		createdAt: new Date(Date.now() - 60_000),
		updatedAt: new Date(),
	});

	const lastUserText = (n: number) =>
		String(requestMessages(n).findLast((m) => m.role === "user")?.content);
	const blocksIn = (text: string) => text.split("[SESSION STATE").length - 1;

	it("appends the block to the last user message once, and keeps it across the run's rounds", async () => {
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);

		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		for (const n of [0, 1]) {
			const text = lastUserText(n);
			expect(text.startsWith("hello\n\n[SESSION STATE")).toBe(true);
			expect(blocksIn(text)).toBe(1);
			expect(text).toContain("- job sft-smoke · RUNNING");
		}
		expect(mocks.listMlServices).toHaveBeenCalledTimes(1);
	});

	it("rebuilds the block when the next run starts, a resume included", async () => {
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([{ content: "waiting" }]);
		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		mocks.create.mockClear();
		mocks.listMlServices.mockResolvedValue([{ ...job("ERROR"), endedAt: new Date() }]);
		scriptRounds([{ content: "it failed" }]);
		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(lastUserText(0)).toContain("- job sft-smoke · ERROR after");
		expect(lastUserText(0)).not.toContain("RUNNING");
	});

	it("marks the ended jobs it listed as told once the first completion has read the block", async () => {
		const ended = { ...job("ERROR"), endedAt: new Date() };
		mocks.listMlServices.mockResolvedValue([job("RUNNING"), ended]);
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);

		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(mocks.markServicesReported).toHaveBeenCalledTimes(1);
		expect(mocks.markServicesReported).toHaveBeenCalledWith([
			{ _id: ended._id, stage: "ERROR", reported: "ERROR" },
		]);
	});

	it("leaves the ended jobs to the next block when the request fails before the model reads it", async () => {
		mocks.listMlServices.mockResolvedValue([{ ...job("ERROR"), endedAt: new Date() }]);
		scriptRounds([{ error: new Error("upstream exploded") }]);

		const { result } = await runFlow({ conv: mlConv() } as Partial<
			Parameters<typeof runMcpFlow>[0]
		>);

		expect(result).toBe("not_applicable");
		expect(mocks.markServicesReported).not.toHaveBeenCalled();
	});

	it("marks nothing when the block lists no ended job", async () => {
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([{ content: "the answer" }]);

		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(mocks.markServicesReported).not.toHaveBeenCalled();
	});

	it("sends no block outside the mode", async () => {
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([{ content: "the answer" }]);

		await runFlow();

		expect(lastUserText(0)).toBe("hello");
		expect(mocks.listMlServices).not.toHaveBeenCalled();
	});

	it("sends no block when the switch is off", async () => {
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([{ content: "the answer" }]);
		config.ML_ASSISTANT_STATE_BLOCK = "false";
		try {
			await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);
		} finally {
			config.ML_ASSISTANT_STATE_BLOCK = "";
		}

		expect(lastUserText(0)).toBe("hello");
		expect(mocks.listMlServices).not.toHaveBeenCalled();
	});

	it("sends no block while the registry is empty", async () => {
		scriptRounds([{ content: "the answer" }]);

		await runFlow({ conv: mlConv() } as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(lastUserText(0)).toBe("hello");
		expect(mocks.listMlServices).toHaveBeenCalledTimes(1);
	});

	it("runs the turn without the block when the registry cannot be read", async () => {
		mocks.listMlArtefacts.mockRejectedValue(new Error("connection reset"));
		mocks.listMlServices.mockResolvedValue([job("RUNNING")]);
		scriptRounds([{ content: "the answer" }]);

		const { result } = await runFlow({ conv: mlConv() } as Partial<
			Parameters<typeof runMcpFlow>[0]
		>);

		expect(result).toBe("completed");
		expect(lastUserText(0)).toBe("hello");
	});
});

describe("runMcpFlow mid-turn service events", () => {
	const mlConv = () =>
		({ _id: new ObjectId(), mlAssistant: true }) as unknown as Parameters<
			typeof runMcpFlow
		>[0]["conv"];
	const inMode = () => ({ conv: mlConv() }) as Partial<Parameters<typeof runMcpFlow>[0]>;

	const EVENT_TEXT =
		"[Harness event, not part of this tool result]\nJob sft-smoke (a10g-small) failed: ERROR after 2m17s. Read its logs with check_job before changing anything.";
	const eventUpdate = (afterToolUuid: string) => ({
		type: MessageUpdateType.HarnessEvent,
		events: [
			{
				serviceId: "svc",
				kind: "job",
				jobId: "0123456789abcdef01234567",
				name: "sft-smoke",
				from: "RUNNING",
				to: "ERROR",
				ranSeconds: 137,
				at: 0,
			},
		],
		text: EVENT_TEXT,
		afterToolUuid,
	});
	const services = [{ jobId: "0123456789abcdef01234567" }];
	const pendingOnce = () =>
		mocks.pendingHarnessEvent.mockImplementationOnce(async (_id, uuid) => ({
			update: eventUpdate(uuid),
			services,
		}));
	const harnessUpdates = (updates: MessageUpdate[]) =>
		updates.filter((u) => u.type === MessageUpdateType.HarnessEvent);

	it("appends the event to the round's last tool result before the next request", async () => {
		pendingOnce();
		scriptRounds([
			{
				toolCalls: [
					{ id: "call_1", name: "do_thing", arguments: "{}" },
					{ id: "call_2", name: "do_thing", arguments: "{}" },
				],
			},
			{ content: "reading the logs" },
		]);

		const { updates, result } = await runFlow(inMode());

		expect(result).toBe("completed");
		expect(mocks.pendingHarnessEvent).toHaveBeenCalledTimes(1);
		const [first, second] = dispatched();
		expect(mocks.pendingHarnessEvent.mock.calls[0][1]).toBe(second.uuid);
		expect(harnessUpdates(updates)).toEqual([eventUpdate(second.uuid)]);
		const next = requestMessages(1);
		expect(next.at(-2)).toEqual({ role: "tool", tool_call_id: first.id, content: "tool ok" });
		expect(next.at(-1)).toEqual({
			role: "tool",
			tool_call_id: second.id,
			content: `tool ok\n\n${EVENT_TEXT}`,
		});
		expect(mocks.markHarnessEventDelivered).toHaveBeenCalledWith(expect.anything(), services);
	});

	it("emits the update before it clears the rows", async () => {
		pendingOnce();
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);
		const order: string[] = [];
		mocks.markHarnessEventDelivered.mockImplementation(async () => {
			order.push("mark");
		});

		const generator = runMcpFlow({ ...context(), ...inMode() } as Parameters<typeof runMcpFlow>[0]);
		for (let step = await generator.next(); !step.done; step = await generator.next()) {
			order.push(step.value.type);
		}

		const emitted = order.indexOf(MessageUpdateType.HarnessEvent);
		expect(emitted).toBeGreaterThan(-1);
		expect(order.indexOf("mark")).toBeGreaterThan(emitted);
	});

	it("looks once per round and changes nothing while no end is pending", async () => {
		const toolRound: Round = { toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] };
		scriptRounds([toolRound, toolRound, toolRound, { content: "done" }]);

		const { updates } = await runFlow(inMode());

		expect(mocks.pendingHarnessEvent).toHaveBeenCalledTimes(3);
		expect(harnessUpdates(updates)).toEqual([]);
		expect(mocks.markHarnessEventDelivered).not.toHaveBeenCalled();
		expect(requestMessages(3).at(-1)).toMatchObject({ role: "tool", content: "tool ok" });
	});

	it("delivers each end in the round it is found and once only", async () => {
		pendingOnce();
		const toolRound: Round = { toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] };
		scriptRounds([toolRound, toolRound, { content: "done" }]);

		const { updates } = await runFlow(inMode());

		expect(harnessUpdates(updates)).toHaveLength(1);
		expect(mocks.markHarnessEventDelivered).toHaveBeenCalledTimes(1);
		expect(String(requestMessages(1).at(-1)?.content)).toContain(EVENT_TEXT);
		expect(requestMessages(2).at(-1)).toMatchObject({ role: "tool", content: "tool ok" });
	});

	it("delivers nothing when the model answers without calling a tool", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMode());
		expect(mocks.pendingHarnessEvent).not.toHaveBeenCalled();
	});

	it("leaves the events for the next run when no completion follows the round", async () => {
		const toolRound: Round = { toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] };
		scriptRounds(Array.from({ length: 100 }, () => toolRound));

		const { result } = await runFlow(inMode());

		expect(result).toBe("exhausted");
		expect(mocks.pendingHarnessEvent).toHaveBeenCalledTimes(99);
	});

	it("leaves the events to the wait when the round parks", async () => {
		mocks.executeToolCalls.mockImplementation(async function* () {
			yield {
				type: "update",
				update: {
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Call,
					uuid: "call_1",
					call: { name: "wait", parameters: {} },
				},
			};
			yield { type: "complete", summary: { toolMessages: [], toolRuns: [], awaitingInput: true } };
		});
		scriptRounds([{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] }]);

		const { result } = await runFlow(inMode());

		expect(result).toBe("awaiting_input");
		expect(mocks.pendingHarnessEvent).not.toHaveBeenCalled();
	});

	it("delivers nothing outside the mode", async () => {
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);
		await runFlow();
		expect(mocks.pendingHarnessEvent).not.toHaveBeenCalled();
	});

	it.each([["ML_ASSISTANT_SERVICE_EVENTS"], ["ML_ASSISTANT_SERVICE_POLLER"]] as const)(
		"delivers nothing with %s off",
		async (key) => {
			scriptRounds([
				{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
				{ content: "done" },
			]);
			config[key] = "false";
			try {
				await runFlow(inMode());
			} finally {
				config[key] = "";
			}
			expect(mocks.pendingHarnessEvent).not.toHaveBeenCalled();
		}
	);
});

describe("runMcpFlow queued user messages", () => {
	const inMode = () =>
		({
			conv: { _id: new ObjectId(), mlAssistant: true },
			messageId: "a1",
		}) as unknown as Partial<Parameters<typeof runMcpFlow>[0]>;
	const QUEUED_TEXT =
		"[The user sent this while you were working.]\n<user_message>\nuse lr 1e-4\n</user_message>";
	const queuedUpdate = (afterToolUuid: string) => ({
		type: MessageUpdateType.QueuedInput,
		inputs: [{ id: "q1", text: "use lr 1e-4", at: 0 }],
		text: QUEUED_TEXT,
		afterToolUuid,
	});
	const queuedUpdates = (updates: MessageUpdate[]) =>
		updates.filter((u) => u.type === MessageUpdateType.QueuedInput);

	it("lets a lone research call check for input while the parent delivers it once", async () => {
		const mode = inMode();
		mocks.takeQueuedInputs.mockImplementationOnce(async (_id, _messageId, uuid) =>
			queuedUpdate(uuid)
		);
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "research", arguments: '{"task":"t"}' }] },
			{ content: "switching to 1e-4" },
		]);

		const { updates } = await runFlow(mode);

		expect(mocks.hasQueuedInputs).toHaveBeenCalledWith(mode.conv?._id);
		expect(mocks.hasQueuedInputs.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.takeQueuedInputs.mock.invocationCallOrder[0]
		);
		expect(mocks.takeQueuedInputs).toHaveBeenCalledTimes(1);
		expect(queuedUpdates(updates)).toEqual([queuedUpdate(dispatched()[0].uuid)]);
		expect(requestMessages(1).at(-1)?.content).toBe(`tool ok\n\n${QUEUED_TEXT}`);
	});

	it("does not ask a research call to yield while another call runs alongside it", async () => {
		scriptRounds([
			{
				toolCalls: [
					{ id: "call_1", name: "research", arguments: '{"task":"t"}' },
					{ id: "call_2", name: "do_thing", arguments: "{}" },
				],
			},
			{ content: "done" },
		]);

		await runFlow(inMode());

		expect(mocks.hasQueuedInputs).not.toHaveBeenCalled();
	});

	it("reads a queued message into the round's last tool result before the next request", async () => {
		mocks.takeQueuedInputs.mockImplementationOnce(async (_id, _messageId, uuid) =>
			queuedUpdate(uuid)
		);
		scriptRounds([
			{
				toolCalls: [
					{ id: "call_1", name: "do_thing", arguments: "{}" },
					{ id: "call_2", name: "do_thing", arguments: "{}" },
				],
			},
			{ content: "switching to 1e-4" },
		]);

		const { updates, result } = await runFlow(inMode());

		expect(result).toBe("completed");
		const [, second] = dispatched();
		expect(mocks.takeQueuedInputs.mock.calls[0].slice(1)).toEqual(["a1", second.uuid]);
		expect(queuedUpdates(updates)).toEqual([queuedUpdate(second.uuid)]);
		expect(requestMessages(1).at(-1)).toEqual({
			role: "tool",
			tool_call_id: second.id,
			content: `tool ok\n\n${QUEUED_TEXT}`,
		});
	});

	it("puts the message after a harness event of the same round", async () => {
		mocks.pendingHarnessEvent.mockImplementationOnce(async (_id, uuid) => ({
			update: {
				type: MessageUpdateType.HarnessEvent,
				events: [],
				text: "[Harness event]",
				afterToolUuid: uuid,
			},
			services: [],
		}));
		mocks.takeQueuedInputs.mockImplementationOnce(async (_id, _messageId, uuid) =>
			queuedUpdate(uuid)
		);
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);

		await runFlow(inMode());

		expect(requestMessages(1).at(-1)?.content).toBe(`tool ok\n\n[Harness event]\n\n${QUEUED_TEXT}`);
	});

	it("leaves the queue to the next turn when the model answers without a tool", async () => {
		scriptRounds([{ content: "the answer" }]);
		await runFlow(inMode());
		expect(mocks.takeQueuedInputs).not.toHaveBeenCalled();
	});

	it("takes nothing outside the mode", async () => {
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{ content: "done" },
		]);
		await runFlow({ messageId: "a1" } as Partial<Parameters<typeof runMcpFlow>[0]>);
		expect(mocks.takeQueuedInputs).not.toHaveBeenCalled();
	});
});

describe("runMcpFlow job labels", () => {
	const inMode = () =>
		({ conv: { _id: new ObjectId(), mlAssistant: true } }) as unknown as Partial<
			Parameters<typeof runMcpFlow>[0]
		>;
	const submission = {
		operation: "run",
		args: { name: "sft-smoke", image: "python:3.12", command: ["python", "train.py"] },
	};
	const dispatched = () =>
		JSON.parse(mocks.executeToolCalls.mock.calls[0][0].calls[0].arguments) as typeof submission;

	beforeEach(() => {
		mocks.servers = [{ name: "hf", url: "https://huggingface.co/mcp" }];
		mocks.mcpTools = [{ type: "function", function: { name: "hf_jobs" } }];
		mocks.mapping = { hf_jobs: { fnName: "hf_jobs", server: "hf", tool: "hf_jobs" } };
		scriptRounds([
			{
				toolCalls: [{ id: "call_1", name: "hf_jobs", arguments: JSON.stringify(submission) }],
			},
			{ content: "submitted" },
		]);
	});

	it("names and labels a submission for the session with the switch unset", async () => {
		await runFlow(inMode());

		expect(dispatched().args).toEqual({
			image: "python:3.12",
			command: ["python", "train.py"],
			labels: { name: "ml-intern-sft-smoke", "ml-intern-session": "0123456789abcdef" },
		});
	});

	it("sends a submission as the model wrote it with ML_ASSISTANT_JOB_LABELS off", async () => {
		config.ML_ASSISTANT_JOB_LABELS = "false";
		try {
			await runFlow(inMode());
		} finally {
			config.ML_ASSISTANT_JOB_LABELS = "";
		}

		expect(dispatched()).toEqual(submission);
		expect(mocks.loadSessionJobLabels).not.toHaveBeenCalled();
	});
});

describe("answers that leave the turn's plan unfinished", () => {
	const startedAt = new Date("2026-11-03T00:00:00Z");
	const turn = (planUpdatedAt: Date, messages?: unknown[]) =>
		({
			conv: {
				_id: new ObjectId(),
				mlAssistant: true,
				messages: messages ?? [
					{ id: "turn", from: "assistant", content: "", createdAt: startedAt },
				],
				plan: {
					goal: "Build the Space",
					steps: [
						{ step: "Check repo files", status: "completed" },
						{ step: "Write app", status: "in_progress" },
						{ step: "Verify build", status: "pending" },
					],
					version: 1,
					updatedAt: planUpdatedAt,
				},
			},
			messageId: "turn",
		}) as unknown as Partial<Parameters<typeof runMcpFlow>[0]>;
	const later = new Date(startedAt.getTime() + 1000);

	// Observed with GLM-class models: reasoning about Qwen's literal empty-think
	// tags ends it at the provider, and the leftover half-thought arrives as the answer.
	it("retries once, naming the open steps, instead of finalizing a mid-task stop", async () => {
		scriptRounds([
			{ content: "— for non-thinking mode. Actually the template appends" },
			{ content: "Done: the Space is live." },
		]);

		const { updates, result } = await runFlow(turn(later));

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("Done: the Space is live.");
		const retry = requestMessages(1);
		expect(retry.at(-2)?.role).toBe("assistant");
		const nudge = String(retry.at(-1)?.content);
		expect(nudge).toContain('"Write app", "Verify build"');
		expect(nudge).not.toContain("Check repo files");
	});

	it("finalizes when the retry stops early again", async () => {
		scriptRounds([{ content: "first stop" }, { content: "second stop" }]);

		const { updates } = await runFlow(turn(later));

		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("second stop");
	});

	it("lets a turn end with only its running step left open", async () => {
		scriptRounds([{ content: "All done." }]);
		const args = turn(later) as { conv: { plan: { steps: Array<{ status: string }> } } };
		args.conv.plan.steps[2].status = "completed";

		const { updates } = await runFlow(args as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toBe("All done.");
	});

	it("leaves a plan from an earlier turn alone", async () => {
		scriptRounds([{ content: "a quick answer to a follow-up" }]);

		const { updates } = await runFlow(turn(new Date(startedAt.getTime() - 1000)));

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toBe("a quick answer to a follow-up");
	});

	it("takes no plan retry after an output-limit cut already had its retry", async () => {
		scriptRounds([
			{ content: "<think>long reasoning", finishReason: "length" },
			{ content: "Concise answer." },
		]);

		const { updates } = await runFlow(turn(later));

		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("Concise answer.");
	});

	it("leaves the plan alone when the plan tool isn't offered", async () => {
		scriptRounds([{ content: "a plain answer" }]);
		const args = turn(later) as { conv: { mlAssistant: boolean } };
		args.conv.mlAssistant = false;

		const { updates } = await runFlow(args as Partial<Parameters<typeof runMcpFlow>[0]>);

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toBe("a plain answer");
	});

	it("counts a steered continuation as the turn it continues", async () => {
		scriptRounds([{ content: "stopped early" }, { content: "finished" }]);

		await runFlow(
			turn(later, [
				{ id: "original", from: "assistant", content: "", createdAt: startedAt },
				{
					id: "turn",
					from: "assistant",
					content: "",
					createdAt: new Date(later.getTime() + 1000),
					queuedContinuationOf: "original",
				},
			])
		);

		expect(mocks.create).toHaveBeenCalledTimes(2);
	});
});

describe("leaked tool-call markup", () => {
	// Observed with GLM-class models: the provider template leaks the model's
	// native tool syntax into content, so the "call" is text the user sees and
	// nothing runs.
	it("retries once when the final answer writes a tool call as markup", async () => {
		scriptRounds([
			{
				content: 'Let me ask: <do_thing>\n<option label="$5">setBudgetUsd=5</option>\n</do_thing>',
			},
			{ content: "Here is a clean answer." },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("Here is a clean answer.");
		// The nudge names the leaked tool and demands a real call.
		const nudge = requestMessages(1).at(-1);
		expect(nudge?.role).toBe("user");
		expect(String(nudge?.content)).toContain("<do_thing>");
		expect(String(nudge?.content)).toContain("function-calling mechanism");
	});

	it("finalizes as-is when the retry leaks again", async () => {
		scriptRounds([
			{ content: "First leak: <do_thing></do_thing>" },
			{ content: "Second leak: <do_thing></do_thing>" },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toContain("Second leak");
	});

	it("leaves markup for tools that are not in the schema alone", async () => {
		scriptRounds([{ content: "In HTML you might write <div> or even <some_other_tool>." }]);

		const { updates } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toContain("<some_other_tool>");
	});

	it.each([
		'args</arg_key><arg_value>{"job_id": "6a99c12c", "tail": 60, "operation": "logs"}</arg_value></tool_call>',
		'args</arg_key><arg_value>{"job_id": "6a99c5ca", "tail": 40}</arg_value><arg_key>operation</arg_key><arg_value>logs</arg_value></tool_call>',
		'<think>The logs call failed. Retry.</think>{"args": {"job_id": "x", "tail": 80}, "operation": "logs"}</arg_value></tool_call>',
		'<arg_value>{"job_id": "x", "operation": "logs", "tail": 80}</arg_value></tool_call>',
	])("catches the leak tail %#, exactly as the provider streamed it", async (leak) => {
		scriptRounds([{ content: leak }, { content: "Here is a clean answer." }]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("Here is a clean answer.");
	});

	it("retries when a half-parsed leak carries no tool name", async () => {
		// What together's GLM-5.3-Flash actually leaked: the provider consumed
		// `<tool_call>hf_jobs<arg_key>` and streamed the rest as content, so the
		// name a tag-based check needs is not in the text at all.
		scriptRounds([
			{
				content:
					'args</arg_key><arg_value>{"job_id": "6a99c12c", "tail": 60, "operation": "logs"}</arg_value></tool_call>',
			},
			{ content: "Here is a clean answer." },
		]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(finalAnswer(updates)).toBe("Here is a clean answer.");
		const nudge = requestMessages(1).at(-1);
		expect(String(nudge?.content)).toContain("</tool_call>");
		expect(String(nudge?.content)).toContain("function-calling mechanism");
	});

	it("leaves an answer that documents the syntax alone", async () => {
		// A single closing tag turns up in an answer about tool calling, or one
		// quoting sample XML. Discarding it would replace a correct answer with an
		// instruction to make a call nobody asked for.
		scriptRounds([
			{
				content:
					"Providers close the block with </tool_call>, and Hermes-style templates use </function> instead.",
			},
		]);

		const { updates } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toContain("</tool_call>");
	});

	it("leaves prose that only mentions the syntax alone", async () => {
		// An answer about the markup opens tags without closing them; only a
		// closing marker means a call the provider half-parsed.
		scriptRounds([
			{ content: "The template writes <tool_call> and then <arg_key> for each argument." },
		]);

		const { updates } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toContain("<arg_key>");
	});

	it("requires a whole tag, not a prefix", async () => {
		// <do_thing_output> is ordinary content, not a leaked call to do_thing.
		scriptRounds([{ content: "The result arrives in a <do_thing_output> element." }]);

		const { updates } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(finalAnswer(updates)).toContain("<do_thing_output>");
	});
});

describe("attachments over the provider's limit", () => {
	const contextError = () =>
		new BadRequestError(
			400,
			{
				message:
					"This model's maximum context length is 1048576 tokens. However, your request resolved to 2700000 input tokens.",
			},
			undefined,
			{}
		);
	const tooLargeError = () =>
		Object.assign(new Error("413 Request Entity Too Large"), { status: 413 });

	function scriptAttachmentHistory() {
		mocks.prepareHistory.mockImplementation(
			async (
				messages: Array<{ from: string; content: string }>,
				_processor: unknown,
				_multimodal: unknown,
				options: HistoryOptionsArg
			) => {
				const minimal = options.attachments === "minimal";
				return {
					messages: [{ role: "user", content: minimal ? "HEAD ONLY" : "WHOLE CSV" }],
					attachments: {
						newest: 0,
						texts: [
							{
								index: 0,
								name: "data.csv",
								total: 8_000_000,
								shown: minimal ? 5_000 : 150_000,
							},
						],
						images: [],
					},
				};
			}
		);
	}

	const notices = (updates: MessageUpdate[]) =>
		updates.flatMap((u) => (u.type === MessageUpdateType.Notice ? [u.text] : []));

	it.each([
		["a context-length 400", contextError],
		["a 413", tooLargeError],
	])("retries once with attachments cut after %s and tells the user", async (_label, error) => {
		scriptAttachmentHistory();
		scriptRounds([{ error: error() }, { content: "read the head" }]);

		const { updates, result } = await runFlow();

		expect(result).toBe("completed");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(requestMessages(0))).toContain("WHOLE CSV");
		expect(JSON.stringify(requestMessages(1))).toContain("HEAD ONLY");
		expect(notices(updates)).toEqual([
			"The model refused the request as too large, so it was sent again with attachments cut: data.csv to its first 5,000 of 8,000,000 characters.",
		]);
		expect(finalAnswer(updates)).toBe("read the head");
	});

	it("names the attachment instead of the provider error when the retry is refused too", async () => {
		scriptAttachmentHistory();
		scriptRounds([{ error: contextError() }, { error: contextError() }]);

		const failure = await runFlow().catch((err: unknown) => err);

		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).name).toBe("AttachmentOverflowError");
		expect((failure as Error).message).toContain("data.csv (8,000,000 characters)");
		expect((failure as Error).message).not.toContain("maximum context length");
	});

	it("does not retry a size refusal with ATTACHMENT_BUDGET off", async () => {
		scriptAttachmentHistory();
		scriptRounds([{ error: contextError() }]);
		config.ATTACHMENT_BUDGET = "false";
		try {
			const { updates, result } = await runFlow();
			expect(result).toBe("not_applicable");
			expect(notices(updates)).toEqual([]);
		} finally {
			config.ATTACHMENT_BUDGET = "";
		}
		expect(mocks.create).toHaveBeenCalledTimes(1);
	});

	it("does not retry a size refusal when there is nothing attached to cut", async () => {
		scriptRounds([{ error: contextError() }]);

		const { result } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(result).toBe("not_applicable");
	});

	it("does not retry other bad requests", async () => {
		scriptAttachmentHistory();
		scriptRounds([
			{
				error: new BadRequestError(
					400,
					{ message: "messages.2.assistant.reasoning_content is unsupported" },
					undefined,
					{}
				),
			},
		]);

		const { result } = await runFlow();

		expect(mocks.create).toHaveBeenCalledTimes(1);
		expect(result).toBe("not_applicable");
	});

	it("tells the user once when the file just sent was cut to the budget", async () => {
		mocks.prepareHistory.mockImplementation(async () => ({
			messages: [{ role: "user", content: "WHOLE CSV" }],
			attachments: {
				newest: 0,
				texts: [{ index: 0, name: "data.csv", total: 8_000_000, shown: 149_990 }],
				images: [],
			},
		}));
		scriptRounds([
			{ toolCalls: [{ id: "call_1", name: "do_thing", arguments: "{}" }] },
			{
				content: "done",
			},
		]);

		const { updates } = await runFlow();

		expect(notices(updates)).toEqual([
			"data.csv is too long to send whole: the model sees 149,990 of its 8,000,000 characters, from the start and the end.",
		]);
	});

	it("does not repeat a notice the message already shows, as on a resume", async () => {
		mocks.prepareHistory.mockImplementation(async () => ({
			messages: [{ role: "user", content: "WHOLE CSV" }],
			attachments: {
				newest: 0,
				texts: [{ index: 0, name: "data.csv", total: 8_000_000, shown: 149_990 }],
				images: [],
			},
		}));
		scriptRounds([{ content: "done" }]);
		const text =
			"data.csv is too long to send whole: the model sees 149,990 of its 8,000,000 characters, from the start and the end.";
		const conv = {
			_id: new ObjectId(),
			messages: [
				{
					id: "a1",
					from: "assistant",
					content: "",
					updates: [{ type: MessageUpdateType.Notice, text }],
				},
			],
		};

		const { updates } = await runFlow({ conv, messageId: "a1" } as unknown as Partial<
			Parameters<typeof runMcpFlow>[0]
		>);

		expect(notices(updates)).toEqual([]);
	});
});

describe("runMcpFlow under Omni", () => {
	const DEEPSEEK = "deepseek-ai/DeepSeek-V4.1-Flash-1017";
	const omni = { id: "omni", name: "omni", isRouter: true, supportsTools: true, parameters: {} };
	const hfConfig = config as unknown as { isHuggingChat: boolean };

	beforeEach(() => {
		hfConfig.isHuggingChat = true;
		mocks.routedTarget = {
			id: DEEPSEEK,
			name: DEEPSEEK,
			supportsTools: true,
			parameters: { max_tokens: 49152 },
			defaultProvider: "novita",
			providerMaxTokens: { scaleway: 32768 },
			providers: [{ provider: "novita" }, { provider: "scaleway" }],
		};
	});
	afterEach(() => {
		hfConfig.isHuggingChat = false;
		mocks.routedTarget = undefined;
		vi.unstubAllGlobals();
	});

	it("asks the routed model's default provider, with the model's own max_tokens", async () => {
		scriptRounds([{ content: "ok" }]);
		await runFlow({ model: omni } as never);
		const body = mocks.create.mock.calls[0][0];
		expect(body.model).toBe(`${DEEPSEEK}:novita`);
		expect(body.max_tokens).toBe(49152);
	});

	it("routes around the default provider when it is down", async () => {
		scriptRounds([{ content: "ok" }]);
		await runFlow({ model: omni } as never);
		const statuses = [503, 200];
		const fetchMock = vi.fn(async () => new Response("{}", { status: statuses.shift() }));
		vi.stubGlobal("fetch", fetchMock);

		await mocks.clientOptions?.fetch?.("https://router.test/v1/chat/completions", {
			method: "POST",
			body: JSON.stringify({ model: `${DEEPSEEK}:novita`, max_tokens: 49152 }),
		});

		const sent = fetchMock.mock.calls.map((call) =>
			JSON.parse((call as unknown as [string, RequestInit])[1].body as string)
		);
		expect(sent).toEqual([
			{ model: `${DEEPSEEK}:novita`, max_tokens: 49152 },
			{ model: DEEPSEEK, max_tokens: 32768 },
		]);
	});

	it("keeps a provider the user picked for the model they chose directly", async () => {
		mocks.routedTarget = undefined;
		scriptRounds([{ content: "ok" }]);
		await runFlow({
			model: { ...(omni as object), id: DEEPSEEK, name: DEEPSEEK, isRouter: false },
			provider: "scaleway",
		} as never);
		const fetchMock = vi.fn(async () => new Response("{}", { status: 429 }));
		vi.stubGlobal("fetch", fetchMock);

		await mocks.clientOptions?.fetch?.("https://router.test/v1/chat/completions", {
			method: "POST",
			body: JSON.stringify({ model: `${DEEPSEEK}:scaleway` }),
		});

		expect(mocks.create.mock.calls[0][0].model).toBe(`${DEEPSEEK}:scaleway`);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});
});
