import { ARTIFACTS_SYSTEM_PROMPT } from "$lib/server/textGeneration/artifacts";

/**
 * Conversation creation stores the system prompt twice: as `conversation.preprompt`
 * and as the content of the root system message. The OpenAI endpoint and the tool
 * flow prepend the preprompt to a leading system message, so left alone the model
 * receives the prompt twice ("<prompt>\n\n<prompt>").
 *
 * The leading system message has to stay in the history while the history is fitted
 * to the context window: the plain endpoint fits the history before it adds the
 * preprompt and only reserves a fixed allowance for it, so the stored copy is what
 * makes a large prompt count against the window. The copy is therefore removed only
 * once the preprompt is added, after windowing, by the two functions below.
 */

/** whether a leading system message only repeats the conversation's stored preprompt */
export function isStoredPrepromptCopy(
	systemContent: unknown,
	conversationPreprompt: string | undefined
): boolean {
	if (typeof systemContent !== "string" || typeof conversationPreprompt !== "string") return false;
	const stored = conversationPreprompt.trim();
	return stored.length > 0 && systemContent.trim() === stored;
}

/**
 * Same check for the plain endpoint, which only receives the resolved preprompt.
 * Outside ML Assistant mode that is the conversation's preprompt, optionally followed
 * by the artifacts instructions, so the stored copy is recognised in both forms.
 */
export function isStoredPrepromptCopyOfResolved(
	systemContent: unknown,
	resolvedPreprompt: string
): boolean {
	if (isStoredPrepromptCopy(systemContent, resolvedPreprompt)) return true;
	if (typeof systemContent !== "string") return false;
	const stored = systemContent.trim();
	return stored.length > 0 && resolvedPreprompt === stored + "\n\n" + ARTIFACTS_SYSTEM_PROMPT;
}
