import type { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import type { Message } from "$lib/types/Message";
import {
	MessageElicitationUpdateType,
	MessageUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
import { isMessageElicitationResolvedUpdate } from "$lib/utils/messageUpdates";
import { turnAbandoned } from "./turnState";

const PARKED_STATES = ["waiting", "awaiting_input"] as const;

/**
 * Abandon everything a stopped turn is parked on: its waiting timer calls and
 * pending elicitations, and every `waiting`/`awaiting_input` turn state in the
 * conversation (a web chat can hold an unanswered question on an older turn
 * while a newer one parks too).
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

	const touched = new Set<Message["id"]>();
	const pending = await collections.mcpElicitations
		.find({ conversationId, status: "pending" }, { projection: { _id: 1, "pending.messageId": 1 } })
		.toArray();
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
		if (closed.matchedCount > 0 && row.pending?.messageId) touched.add(row.pending.messageId);
	}

	const parked = await collections.turnStates
		.find({ conversationId, status: { $in: [...PARKED_STATES] } }, { projection: { messageId: 1 } })
		.toArray();
	let closedAny = false;
	for (const state of parked) {
		if (await turnAbandoned(conversationId, state.messageId, reason, [...PARKED_STATES])) {
			closedAny = true;
			touched.add(state.messageId);
		}
	}

	for (const messageId of touched) await persistStopOutcome(conversationId, messageId);
	if (!closedAny) return false;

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

/**
 * Write what a stop recorded for one turn into its stored message: a cancel
 * for each question the stop closed, and the failed turn state. The web reads
 * both from the message alone — without them a cancelled question stays
 * answerable and a stopped wait keeps its countdown.
 *
 * Pushes only what the message is missing, so it is safe to repeat. A producer
 * that parked calls it after its final save: that save rewrites every message
 * from the producer's pre-stop copy, dropping whatever the stop path pushed.
 */
export async function persistStopOutcome(
	conversationId: ObjectId,
	messageId: Message["id"]
): Promise<void> {
	const [state, closedPrompts, conv] = await Promise.all([
		collections.turnStates.findOne(
			{ conversationId, messageId },
			{ projection: { status: 1, error: 1 } }
		),
		collections.mcpElicitations
			.find(
				{
					conversationId,
					"pending.messageId": messageId,
					status: "resolved",
					resolution: "aborted",
					"resume.status": "abandoned",
				},
				{ projection: { elicitationId: 1 } }
			)
			.toArray(),
		collections.conversations.findOne(
			{ _id: conversationId, "messages.id": messageId },
			{ projection: { "messages.$": 1 } }
		),
	]);
	const message = conv?.messages?.[0];
	if (!message) return;
	const stored = message.updates ?? [];

	const resolved = new Set(
		stored.filter(isMessageElicitationResolvedUpdate).map((u) => u.elicitationId)
	);
	const missing: MessageUpdate[] = closedPrompts
		.filter((row) => !resolved.has(row.elicitationId))
		.map((row) => ({
			type: MessageUpdateType.Elicitation,
			subtype: MessageElicitationUpdateType.Resolved,
			elicitationId: row.elicitationId,
			action: "cancel",
			resolution: "aborted",
		}));

	const lastState = stored.findLast((u) => u.type === MessageUpdateType.TurnState);
	const stateMissing =
		state?.status === "failed" &&
		!(lastState?.type === MessageUpdateType.TurnState && lastState.state === "failed");
	if (stateMissing) {
		missing.push({
			type: MessageUpdateType.TurnState,
			state: "failed",
			serverNow: Date.now(),
			...(state.error ? { error: state.error } : {}),
		});
	}
	if (missing.length === 0) return;

	const now = new Date();
	await collections.conversations.updateOne({ _id: conversationId, "messages.id": messageId }, {
		$set: {
			...(stateMissing ? { "messages.$.interrupted": true } : {}),
			"messages.$.updatedAt": now,
			updatedAt: now,
		},
		$push: { "messages.$.updates": { $each: missing } },
	} as never);
}
