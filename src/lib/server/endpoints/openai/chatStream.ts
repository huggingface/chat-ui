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
	let line = "";
	let lineOverflow = false;
	let ignoreNextLf = false;
	let dataLines = 0;
	let doneData = false;
	const decoder = new TextDecoder();
	const body = response.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(bytes, controller) {
				if (!sawDone) {
					for (const char of decoder.decode(bytes, { stream: true })) {
						if (char === "\r" || char === "\n") {
							if (char === "\n" && ignoreNextLf) {
								ignoreNextLf = false;
								continue;
							}
							ignoreNextLf = char === "\r";
							if (line === "" && !lineOverflow) {
								sawDone = dataLines === 1 && doneData;
								dataLines = 0;
								doneData = false;
							} else if (!lineOverflow && line.startsWith("data:")) {
								let value = line.slice(5);
								if (value.startsWith(" ")) value = value.slice(1);
								dataLines++;
								doneData = value === "[DONE]";
							} else if (lineOverflow && line.startsWith("data:")) {
								dataLines++;
								doneData = false;
							}
							line = "";
							lineOverflow = false;
						} else {
							ignoreNextLf = false;
							if (line.length < 12) line += char;
							else lineOverflow = true;
						}
					}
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
