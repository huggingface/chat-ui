import type OpenAI from "openai";
import { Stream } from "openai/streaming";

type Chunk = OpenAI.Chat.Completions.ChatCompletionChunk;

export class IncompleteChatStreamError extends Error {
	constructor() {
		super(
			"The provider closed the stream before confirming completion. The reply may be incomplete."
		);
	}
}

export async function* readChatStream(
	response: Response,
	signal?: AbortSignal
): AsyncGenerator<Chunk> {
	if (!response.body) throw new IncompleteChatStreamError();

	// The SDK consumes [DONE] without yielding it. Watch for the SSE data line
	// on the same stream so a provider that sends only [DONE] still works.
	let sawDone = false;
	let tail = "\n";
	const decoder = new TextDecoder();
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(bytes, controller) {
				if (!sawDone) {
					const text = tail + decoder.decode(bytes, { stream: true });
					sawDone = /[\r\n]data: ?\[DONE\](?:\r\n\r\n|\n\n|\r\r)/.test(text);
					// A marker can straddle network chunks. Never retain the full reply.
					tail = text.slice(-"\ndata: [DONE]\r\n\r\n".length);
				}
				controller.enqueue(bytes);
			},
		})
	);

	const stream = Stream.fromSSEResponse<Chunk>(new Response(body, response), new AbortController());
	let sawFinish = false;
	for await (const chunk of stream) {
		if (chunk.choices?.[0]?.finish_reason) sawFinish = true;
		yield chunk;
	}
	if (!sawFinish && !sawDone && !signal?.aborted && !stream.controller.signal.aborted) {
		throw new IncompleteChatStreamError();
	}
}
