import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { collections, ready } from "$lib/server/database";
import { createTestConversation, createTestUser } from "$lib/server/api/__tests__/testHelpers";
import { generateConversationResponse } from "$lib/server/generation/conversationRequest";
import { PATCH } from "../../../routes/conversation/[id]/+server";

const ROOT = "11111111-1111-4111-8111-111111111111";
const U1 = "22222222-2222-4222-8222-222222222222";
const A1 = "33333333-3333-4333-8333-333333333333";

beforeAll(async () => {
	await ready;
});

function getBodyReader(response: Response) {
	if (!response.body) throw new Error("no body");
	return response.body.getReader();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Slow OpenAI-compatible stream: a few tokens, spaced out, then [DONE]. */
function slowStream(chunks: string[], delayMs: number): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const c of chunks) {
				await sleep(delayMs);
				const payload = {
					id: "chatcmpl-test",
					object: "chat.completion.chunk",
					created: 0,
					model: "test-org/test-model",
					choices: [{ index: 0, delta: { content: c }, finish_reason: null }],
				};
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
			}
			const end = {
				id: "chatcmpl-test",
				object: "chat.completion.chunk",
				created: 0,
				model: "test-org/test-model",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			};
			controller.enqueue(encoder.encode(`data: ${JSON.stringify(end)}\n\n`));
			controller.enqueue(encoder.encode("data: [DONE]\n\n"));
			controller.close();
		},
	});
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

async function conversationWithOneExchange(locals: App.Locals, title: string) {
	const now = new Date();
	return createTestConversation(locals, {
		title,
		model: "test-org/test-model",
		rootMessageId: ROOT,
		messages: [
			{ id: ROOT, from: "system", content: "", children: [U1], createdAt: now, updatedAt: now },
			{
				id: U1,
				from: "user",
				content: "hello",
				ancestors: [ROOT],
				children: [A1],
				createdAt: now,
				updatedAt: now,
			},
			{
				id: A1,
				from: "assistant",
				content: "hi",
				ancestors: [ROOT, U1],
				children: [],
				createdAt: now,
				updatedAt: now,
			},
		],
	} as never);
}

function send(locals: App.Locals, conversationId: string) {
	const data = new FormData();
	data.set(
		"data",
		JSON.stringify({ inputs: "List twenty ideas", id: A1, generationId: crypto.randomUUID() })
	);
	return generateConversationResponse({
		request: new Request("http://localhost/conversation", { method: "POST", body: data }),
		locals,
		params: { id: conversationId },
		getClientAddress: () => "127.0.0.1",
	} as never);
}

describe("renaming a conversation while a reply streams (#2833)", () => {
	const realFetch = globalThis.fetch;
	const created: string[] = [];

	afterEach(async () => {
		globalThis.fetch = realFetch;
		for (const id of created) {
			const { ObjectId } = await import("mongodb");
			await collections.conversations.deleteOne({ _id: new ObjectId(id) });
		}
		created.length = 0;
	});

	it("keeps the new title after the reply finishes", { timeout: 30000 }, async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/chat/completions")) {
				return slowStream(["One", " idea", " two", " ideas", " three", " ideas"], 250);
			}
			return realFetch(input, init);
		}) as typeof fetch;

		const { locals } = await createTestUser();
		const conv = await conversationWithOneExchange(locals, "Generated title");
		const id = conv._id.toString();
		created.push(id);

		const response = await send(locals, id);
		const reader = getBodyReader(response);
		// Let the stream get going, then rename while it is still running.
		await sleep(400);
		const rename = await PATCH({
			request: new Request(`http://localhost/conversation/${id}`, {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "Lisbon weekend" }),
			}),
			locals,
			params: { id },
		} as never);
		expect(rename.status).toBe(200);
		const mid = await collections.conversations.findOne({ _id: conv._id });
		expect(mid?.title).toBe("Lisbon weekend");

		// Drain the stream to the end so the final save runs.
		for (;;) {
			const { done } = await reader.read();
			if (done) break;
		}
		await sleep(200);

		const stored = await collections.conversations.findOne({ _id: conv._id });
		expect(stored?.messages.at(-1)?.content).toContain("ideas");
		expect(stored?.title).toBe("Lisbon weekend");
	});

	it("still saves a generated title when nobody renamed", { timeout: 30000 }, async () => {
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.includes("/chat/completions")) {
				if (init?.body && String(init.body).includes("titling assistant")) {
					return new Response(
						JSON.stringify({
							id: "t",
							object: "chat.completion",
							created: 0,
							model: "test-org/test-model",
							choices: [
								{
									index: 0,
									message: { role: "assistant", content: "Twenty ideas" },
									finish_reason: "stop",
								},
							],
						}),
						{ headers: { "content-type": "application/json" } }
					);
				}
				return slowStream(["One", " idea"], 50);
			}
			return realFetch(input, init);
		}) as typeof fetch;

		const { locals } = await createTestUser();
		const conv = await conversationWithOneExchange(locals, "New Chat");
		const id = conv._id.toString();
		created.push(id);

		const response = await send(locals, id);
		const rd = getBodyReader(response);
		for (;;) {
			const { done } = await rd.read();
			if (done) break;
		}
		await sleep(200);

		const stored = await collections.conversations.findOne({ _id: conv._id });
		expect(stored?.title).toBe("hello");
	});
});
