import type { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import {
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageElicitationResolvedUpdate,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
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

	// One by one, so only the prompts this stop actually closed get an update:
	// the transcript derives a question's resolution from that update alone, and
	// without it the cancelled question stays answerable after a reload.
	const pending = await collections.mcpElicitations
		.find(
			{ conversationId, status: "pending" },
			{ projection: { _id: 1, elicitationId: 1, "pending.messageId": 1 } }
		)
		.toArray();
	const resolvedByMessage = new Map<string, MessageElicitationResolvedUpdate[]>();
	for (const row of pending) {
		const closed = await collections.mcpElicitations.updateOne(
			{ _id: row._id, status: "pending" },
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
		const messageId = row.pending?.messageId;
		if (closed.matchedCount === 0 || !messageId) continue;
		const updates = resolvedByMessage.get(messageId) ?? [];
		updates.push({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Resolved,
			elicitationId: row.elicitationId,
			action: "cancel",
			resolution: "aborted",
		});
		resolvedByMessage.set(messageId, updates);
	}

	const parked = await collections.turnStates.findOne({
		conversationId,
		status: { $in: ["waiting", "awaiting_input"] },
	});
	// the update goes into the message too, the web reads a turn state from there
	const failed = parked
		? await turnAbandoned(conversationId, parked.messageId, reason, ["waiting", "awaiting_input"])
		: null;
	if (parked && failed) {
		const updates: MessageUpdate[] = [...(resolvedByMessage.get(parked.messageId) ?? []), failed];
		resolvedByMessage.delete(parked.messageId);
		await collections.conversations.updateOne(
			{ _id: conversationId, "messages.id": parked.messageId },
			{
				$set: { "messages.$.interrupted": true, "messages.$.updatedAt": now, updatedAt: now },
				$push: { "messages.$.updates": { $each: updates } },
			} as never
		);
	}
	for (const [messageId, updates] of resolvedByMessage) {
		await collections.conversations.updateOne({ _id: conversationId, "messages.id": messageId }, {
			$set: { "messages.$.updatedAt": now, updatedAt: now },
			$push: { "messages.$.updates": { $each: updates } },
		} as never);
	}
	if (!failed) return false;

	// No parked run will consume the stop marker now; delete it so it cannot
	// abort the next turn. But the marker is conversation-wide: a producer still
	// live here (another pod's, which the local registry cannot reach) needs it
	// to stop, and consumes it itself when it does. A fresh run registers its
	// generation before it records a running turn state, so check both; a dead
	// producer's leftover only delays the cleanup to the next turn's stale sweep.
	const [runningTurn, runningGeneration] = await Promise.all([
		collections.turnStates.findOne(
			{ conversationId, status: "running" },
			{ projection: { _id: 1 } }
		),
		collections.generations.findOne(
			{ conversationId, status: "running" },
			{ projection: { _id: 1 } }
		),
	]);
	if (!runningTurn && !runningGeneration) {
		// Guarded on the write this stop made, like the mlRun stop path did.
		await collections.abortedGenerations.deleteOne({ conversationId, updatedAt: { $lte: now } });
	}
	return true;
}
