import type { EndpointMessage } from "./endpoints";

/**
 * Conversation creation stores the system prompt twice: as `conversation.preprompt`
 * and as the content of the root system message. At generation time the root system
 * message is part of the history and the preprompt is passed separately, and the
 * OpenAI endpoint and the tool flow prepend the preprompt to an existing leading
 * system message. Left alone, that sends the prompt twice ("<prompt>\n\n<prompt>").
 *
 * Drop the leading system message when it only repeats the conversation's preprompt,
 * so the preprompt reaches the model once. Conversations saved before this fix carry
 * the same copy, so this runs at generation time rather than only at creation.
 * A leading system message that says anything else is kept and still composed
 * after the preprompt.
 */
export function dropDuplicatePreprompt(
	messages: EndpointMessage[],
	conversationPreprompt: string | undefined
): EndpointMessage[] {
	const preprompt = typeof conversationPreprompt === "string" ? conversationPreprompt.trim() : "";
	if (!preprompt || messages.length === 0) return messages;

	const first = messages[0];
	if (first?.from !== "system" || typeof first.content !== "string") return messages;
	if (first.content.trim() !== preprompt) return messages;

	return messages.slice(1);
}
