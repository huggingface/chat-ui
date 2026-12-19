import { describe, expect, it } from "vitest";
import { IncompleteChatStreamError, readChatStream } from "./chatStream";

function response(...chunks: string[]) {
	return new Response(
		new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
				controller.close();
			},
		})
	);
}

const token = 'data: {"choices":[{"delta":{"content":"[DONE]"},"finish_reason":null}]}\n\n';

describe("chat stream completion", () => {
	it("recognizes a split CRLF terminator and preserves the content", async () => {
		const stream = readChatStream(response(token, "data: [D", "ONE]\r", "\n\r\n"));
		const chunks = [];
		for await (const chunk of stream) chunks.push(chunk);
		expect(chunks.map((chunk) => chunk.choices[0].delta.content)).toEqual(["[DONE]"]);
	});

	it("recognizes a completion event with other valid SSE fields", async () => {
		const stream = readChatStream(response(token, "data: [DONE]\nid: 42\n\n"));
		const chunks = [];
		for await (const chunk of stream) chunks.push(chunk);
		expect(chunks.map((chunk) => chunk.choices[0].delta.content)).toEqual(["[DONE]"]);
	});

	it("does not mistake model text or a comment for a completion marker", async () => {
		const stream = readChatStream(response(token, ": data: [DONE]\n\n"));
		expect((await stream.next()).value.choices[0].delta.content).toBe("[DONE]");
		await expect(stream.next()).rejects.toThrow(IncompleteChatStreamError);
	});

	it("leaves an intentional stop to the caller", async () => {
		const controller = new AbortController();
		const stream = readChatStream(response(token), controller.signal);
		await stream.next();
		controller.abort();
		expect((await stream.next()).done).toBe(true);
	});

	it("keeps the provider's error when the last event is an error", async () => {
		const stream = readChatStream(response('data: {"error":{"message":"overloaded"}}\n\n'));
		await expect(stream.next()).rejects.toThrow("overloaded");
	});
});
