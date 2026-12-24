import type { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { turnAbandoned } from "./turnState";

/**
 * Abandon everything a stopped turn is parked on: its waiting timer calls and
 * pending elicitations, and the `waiting`/`awaiting_input` turn state itself.
 *
 * A parked turn has no live producer to notice an abort — that is the point of
 * parking — so without this the sweeper resumes it at `resumeAt` as if the
 * stop never happened. Returns whether a parked turn state was closed.
 */
export async function abandonParkedTurn(
	conversationId: ObjectId,
	reason: string
): Promise<boolean> {
	const now = new Date();
	await collections.parkedCalls.updateMany(
		{ conversationId, status: "waiting" },
		{ $set: { status: "abandoned", abandonedReason: reason, updatedAt: now } }
	);
	await collections.mcpElicitations.updateMany(
		{ conversationId, status: "pending" },
		{
			$set: {
				status: "resolved",
				action: "cancel",
				resolution: "aborted",
				resolvedAt: now,
				updatedAt: now,
				resume: { status: "abandoned", takenAt: now, attempts: 0, abandonedReason: reason },
			},
		}
	);
	const parked = await collections.turnStates.findOne({
		conversationId,
		status: { $in: ["waiting", "awaiting_input"] },
	});
	// the update goes into the message too, the web reads a turn state from there
	const failed =
		parked &&
		(await turnAbandoned(conversationId, parked.messageId, reason, ["waiting", "awaiting_input"]));
	if (!parked || !failed) return false;
	// No run will consume the stop marker now; delete it so it cannot abort the
	// next turn. Guarded on the write this stop made, like the mlRun stop path did.
	await collections.abortedGenerations.deleteOne({ conversationId, updatedAt: { $lte: now } });
	await collections.conversations.updateOne(
		{ _id: conversationId, "messages.id": parked.messageId },
		{
			$set: { "messages.$.interrupted": true, "messages.$.updatedAt": now, updatedAt: now },
			$push: { "messages.$.updates": failed },
		} as never
	);
	return true;
}
