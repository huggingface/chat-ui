import type { Message } from "$lib/types/Message";
import { messageForStorage } from "./compressUpdates";

// A running turn owns the generated fields, but another request can add children
// or score the message before this snapshot is saved.
export function generationMessageUpdate(message: Message) {
	const stored = messageForStorage(message);
	// A shape conversion can remove fields that existed in the previous snapshot.
	const unset: Record<string, ""> = {};
	if (stored.reasoning === undefined) unset["messages.$.reasoning"] = "";
	if (stored.contentShape === undefined) unset["messages.$.contentShape"] = "";
	return {
		$set: {
			"messages.$.content": stored.content,
			"messages.$.updates": stored.updates,
			"messages.$.materializedSeq": message.materializedSeq,
			"messages.$.updatedAt": new Date(),
			...(stored.reasoning !== undefined ? { "messages.$.reasoning": stored.reasoning } : {}),
			...(stored.contentShape !== undefined
				? { "messages.$.contentShape": stored.contentShape }
				: {}),
			...(message.files !== undefined ? { "messages.$.files": message.files } : {}),
			...(message.routerMetadata !== undefined
				? { "messages.$.routerMetadata": message.routerMetadata }
				: {}),
			...(message.interrupted !== undefined
				? { "messages.$.interrupted": message.interrupted }
				: {}),
			updatedAt: new Date(),
		},
		...(Object.keys(unset).length > 0 ? { $unset: unset } : {}),
	};
}
