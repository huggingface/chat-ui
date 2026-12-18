import type { Filter, UpdateResult } from "mongodb";
import { error } from "@sveltejs/kit";
import { collections } from "$lib/server/database";
import type { Conversation } from "$lib/types/Conversation";
import { isMlAssistantConversation } from "$lib/server/mlAssistant";
import { mlAssistantModelIds } from "$lib/server/mlAssistantModels";
import { models } from "$lib/server/models";

/** The mutable conversation settings both PATCH endpoints expose. */
export interface ConversationSettingsUpdate {
	title?: string;
	model?: string;
}

/**
 * Apply a title/model change, backfilling producer metadata when the pinned
 * model changes.
 *
 * Shared rather than duplicated because getting this wrong is silent: switching
 * the model means every prior assistant message was produced by the OLD model,
 * and those messages carry no `routerMetadata.model` of their own — it is only
 * ever stamped for the "omni" router alias. Without the backfill, history
 * replay's same-producer check treats them as produced by the newly selected
 * model and attaches the old model's reasoning to a turn it never produced. An
 * endpoint that changes `model` with a plain `$set` reintroduces exactly that,
 * which is what happened while only the legacy handler had the pipeline.
 *
 * Runs as an aggregation pipeline so the backfill is computed server-side from
 * the document as it exists at write time: mapping a snapshot read earlier in
 * the request and writing it back would replace the whole array, discarding
 * anything persisted in between — an in-flight generation rewrites the same
 * array on every token batch. `$model` is likewise the currently pinned model
 * rather than one read earlier, so the id stamped is always the one messages
 * were actually produced under, and the `$ne` gate means a switch that raced
 * ahead leaves history untouched instead of restamping it.
 *
 * Callers own authorization: pass a filter that already scopes to the caller.
 */
export async function applyConversationSettings(
	filter: Filter<Conversation>,
	values: ConversationSettingsUpdate
): Promise<UpdateResult> {
	const updateValues = {
		// Titles are model-generated, so they can carry think markup.
		...(values.title !== undefined && {
			title: values.title.replace(/<\/?think>/gi, "").trim(),
		}),
		...(values.model !== undefined && { model: values.model }),
	};

	if (values.model === undefined) {
		return collections.conversations.updateOne(filter, { $set: updateValues });
	}

	// Here, not in the endpoints: an ML Intern conversation may only move within
	// the mode's fixed set, and a guard that lives in one handler is exactly how
	// the other one came to bypass it.
	const current = await collections.conversations.findOne(filter, {
		projection: { mlAssistant: 1 },
	});
	if (
		current &&
		isMlAssistantConversation(current) &&
		!mlAssistantModelIds().includes(values.model)
	) {
		error(400, "This model is not available for ML Intern conversations");
	}

	const newModel = values.model;
	return collections.conversations.updateOne(filter, [
		{
			$set: {
				messages: {
					$cond: [
						{ $ne: ["$model", newModel] },
						{
							$map: {
								input: "$messages",
								as: "m",
								in: {
									$cond: [
										{
											$and: [
												{ $eq: ["$$m.from", "assistant"] },
												// No producer of its own — see the note above.
												{ $eq: [{ $ifNull: ["$$m.routerMetadata.model", ""] }, ""] },
											],
										},
										{
											$mergeObjects: [
												"$$m",
												{
													// Merged rather than replaced so an existing `route` or
													// `provider` survives; `route` is required by the type,
													// hence the default underneath.
													routerMetadata: {
														$mergeObjects: [
															{ route: "" },
															{ $ifNull: ["$$m.routerMetadata", {}] },
															{ model: "$model" },
														],
													},
												},
											],
										},
										"$$m",
									],
								},
							},
						},
						"$messages",
					],
				},
			},
		},
		// Separate stage: within one `$set` every expression sees the input
		// document, so the backfill above must resolve `$model` before this
		// overwrites it.
		{ $set: updateValues },
		// an explicit switch replaces a pick still waiting for the next turn
		{ $unset: "pendingModel" },
	]);
}

/**
 * Switch to the model picked for the next turn, as that turn starts. A pick is held rather than
 * applied at once because a turn that is running, or parked on a job or a question, keeps reading
 * the conversation's model, and its saves would overwrite the producer backfill.
 *
 * The caller's copy gets the same switch and backfill as the stored document: the turn saves that
 * copy's messages over the stored ones.
 */
export async function applyPendingModel(conv: Conversation): Promise<void> {
	const picked = conv.pendingModel;
	if (!picked) return;
	delete conv.pendingModel;
	const usable =
		picked !== conv.model &&
		models.some((m) => m.id === picked) &&
		(!isMlAssistantConversation(conv) || mlAssistantModelIds().includes(picked));
	if (!usable) {
		await collections.conversations.updateOne({ _id: conv._id }, { $unset: { pendingModel: "" } });
		return;
	}
	await applyConversationSettings({ _id: conv._id }, { model: picked });
	for (const message of conv.messages) {
		if (message.from === "assistant" && !message.routerMetadata?.model)
			message.routerMetadata = { route: "", ...message.routerMetadata, model: conv.model };
	}
	conv.model = picked;
}
