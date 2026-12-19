import { offloadStoredToolImages } from "$lib/server/files/toolImages";
import { authCondition } from "$lib/server/auth";
import { collections } from "$lib/server/database";
import { config } from "$lib/server/config";
import { models } from "$lib/server/models";
import { ERROR_MESSAGES } from "$lib/stores/errors";
import type { Message } from "$lib/types/Message";
import { error } from "@sveltejs/kit";
import { ObjectId } from "mongodb";
import { z } from "zod";
import {
	MessageToolUpdateType,
	MessageUpdateStatus,
	MessageUpdateType,
	MessageElicitationUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
import { uploadFile } from "$lib/server/files/uploadFile";
import { convertLegacyConversation } from "$lib/utils/tree/convertLegacyConversation";
import { isMessageId } from "$lib/utils/tree/isMessageId";
import { acceptTrackioViews } from "$lib/server/trackioViews";
import { MAX_VIEWS_PER_MESSAGE } from "$lib/utils/trackioView";
import { MAX_QUOTES_PER_MESSAGE } from "$lib/utils/paper";
import { acceptPaperQuotes } from "$lib/server/papers/quotes";
import { buildSubtree } from "$lib/utils/tree/buildSubtree.js";
import { addChildren } from "$lib/utils/tree/addChildren.js";
import { addSibling } from "$lib/utils/tree/addSibling.js";
import { usageLimits } from "$lib/server/usageLimits";
import { textGeneration } from "$lib/server/textGeneration";
import type { TextGenerationContext } from "$lib/server/textGeneration/types";
import type { McpServerConfig } from "$lib/server/mcp/httpClient";
import type { McpElicitation } from "$lib/types/McpElicitation";
import { isMlAssistantConversation } from "$lib/server/mlAssistant";
import { requestProvider } from "$lib/server/requestProvider";
import { upstreamErrorCode } from "$lib/server/endpoints/openai/providerFallback";
import { isOutOfCredits } from "$lib/utils/paymentErrors";
import { clearOutOfCredits, markOutOfCredits } from "$lib/server/outOfCredits";
import { stampMlHarness } from "$lib/server/mlAssistantHarness";
import { ML_ASSISTANT_EFFORT } from "$lib/constants/mlAssistant";
import { logger } from "$lib/server/logger.js";
import {
	compressUpdatesForStorage,
	messageForStorage,
} from "$lib/server/generation/compressUpdates";
import { restoreRunningShape } from "$lib/utils/messageShape";
import { applyUpdateToMessage } from "$lib/server/generation/applyUpdate";
import { AbortRegistry } from "$lib/server/abortRegistry";
import { createGenerationWriter, type GenerationWriter } from "$lib/server/generation/writer";
import { isDocumentTooLarge, TOO_LARGE_ERROR } from "$lib/server/generation/documentTooLarge";
import { turnEnded, turnRunning } from "$lib/server/generation/turnState";
import { clampStoppedContent } from "$lib/server/stopTruncation";
import { MetricsServer } from "$lib/server/metrics";
import { randomUUID } from "$lib/utils/randomUuid";

// How long a stop marker is protected from the pre-flight cleanup of a new
// generation. A marker younger than this may still be awaiting observation by
// a running generation's 300ms watcher (possibly on another pod); deleting it
// would lose the stop. Aborted generations consume their marker on shutdown,
// so markers normally live far shorter than this.
const STOP_MARKER_GRACE_MS = 5_000;

export async function generateConversationResponse({
	request,
	locals,
	params,
	getClientAddress,
	queuedStart = false,
}: {
	request: Request;
	locals: App.Locals;
	params: { id: string };
	getClientAddress: () => string;
	/** the queue drain already holds the turn start */
	queuedStart?: boolean;
}) {
	const id = z.string().parse(params.id);
	const convId = new ObjectId(id);
	const promptedAt = new Date();

	const userId = locals.user?._id ?? locals.sessionId;

	// check user
	if (!userId) {
		error(401, "Unauthorized");
	}

	// check if the user has access to the conversation
	let conv = await collections.conversations.findOne({
		_id: convId,
		...authCondition(locals),
	});

	if (conv && !conv.rootMessageId) {
		const res = await collections.conversations.updateOne(
			{
				_id: convId,
			},
			{
				$set: { ...conv, ...convertLegacyConversation(conv) },
			}
		);

		if (!res.acknowledged) {
			error(500, "Failed to convert conversation");
		}

		// Re-read what actually persisted rather than trusting our in-memory
		// conversion: concurrent requests converting the same legacy conversation
		// each mint different synthetic root/message ids, and only one $set wins.
		// Appending to a losing tree would corrupt the conversation. The re-fetch
		// stays inside this branch so the common (already-converted) path keeps
		// its single findOne.
		conv = await collections.conversations.findOne({
			_id: convId,
			...authCondition(locals),
		});
	}

	if (!conv) {
		error(404, "Conversation not found");
	}

	// A new generation invalidates any stale stop marker for this conversation.
	// The abortedGenerations collection is the cross-pod abort channel:
	// stop-generating upserts a marker, and the watcher in the stream below
	// polls it. Clearing stale markers here — before the client could possibly
	// issue a stop for THIS generation (its fetch has not returned yet) — means
	// any marker observed later was meant for us, with no wall-clock comparison
	// between pods needed. Markers younger than the grace window are preserved:
	// they belong to a stop for a still-winding-down generation in this same
	// conversation (e.g. issued from another tab), whose watcher must get the
	// chance to observe them; aborted generations consume their marker on
	// shutdown, so a fresh marker is never a stale one.
	await Promise.all([
		collections.abortedGenerations.deleteOne({
			conversationId: convId,
			updatedAt: { $lt: new Date(Date.now() - STOP_MARKER_GRACE_MS) },
		}),
		// register the event for ratelimiting; must complete before the counts
		// below so the current message is included in its own rate-limit window
		collections.messageEvents.insertOne({
			type: "message",
			userId,
			createdAt: new Date(),
			expiresAt: new Date(Date.now() + 60_000),
			ip: getClientAddress(),
		}),
	]);

	if (usageLimits?.messagesPerMinute) {
		// check if the user is rate limited
		const nEvents = Math.max(
			...(await Promise.all([
				collections.messageEvents.countDocuments({
					userId,
					type: "message",
					expiresAt: { $gt: new Date() },
				}),
				collections.messageEvents.countDocuments({
					ip: getClientAddress(),
					type: "message",
					expiresAt: { $gt: new Date() },
				}),
			]))
		);
		if (nEvents > usageLimits.messagesPerMinute) {
			error(429, ERROR_MESSAGES.rateLimited);
		}
	}

	if (usageLimits?.messages && conv.messages.length > usageLimits.messages) {
		error(
			429,
			`This conversation has more than ${usageLimits.messages} messages. Start a new one to continue`
		);
	}

	// fetch the model
	const storedModel = models.find((m) => m.id === conv.model);

	if (!storedModel) {
		error(410, "Model not available anymore");
	}

	// finally parse the content of the request
	const form = await request.formData();

	const json = form.get("data");

	if (!json || typeof json !== "string") {
		error(400, "Invalid request");
	}

	const {
		inputs: newPrompt,
		id: messageId,
		is_retry: isRetry,
		resumeElicitationId,
		generationId,
		selectedMcpServerNames,
		selectedMcpServers,
		timezone,
		dashboardViews: rawDashboardViews,
		paperQuotes: rawPaperQuotes,
	} = z
		.object({
			id: z.string().uuid().refine(isMessageId).optional(), // parent message id to append to for a normal message, or the message id for a retry/continue
			// client-chosen id for this generation run, echoed back by the stop
			// request so a stop point can be matched to the run it belongs to
			generationId: z.string().uuid().optional(),
			inputs: z.optional(
				z
					.string()
					.min(1)
					.transform((s) => s.replace(/\r\n/g, "\n"))
			),
			is_retry: z.optional(z.boolean()),
			/** Continue the tool call a durable elicitation parked, before generating. */
			resumeElicitationId: z.optional(z.string().uuid()),
			selectedMcpServerNames: z.optional(z.array(z.string())),
			selectedMcpServers: z
				.optional(
					z.array(
						z.object({
							name: z.string(),
							url: z.string(),
							headers: z
								.optional(z.array(z.object({ key: z.string(), value: z.string() })))
								.default([]),
							oauthConnectionId: z.string().optional(),
						})
					)
				)
				.default([]),
			timezone: z.optional(z.string()),
			dashboardViews: z.optional(z.array(z.unknown()).max(MAX_VIEWS_PER_MESSAGE)),
			paperQuotes: z.optional(z.array(z.unknown()).max(MAX_QUOTES_PER_MESSAGE)),
			files: z.optional(
				z.array(
					z.object({
						type: z.literal("base64").or(z.literal("hash")),
						name: z.string(),
						value: z.string(),
						mime: z.string(),
					})
				)
			),
		})
		.parse(JSON.parse(json));

	// Attach MCP selection to locals so the text generation pipeline can consume it
	try {
		(locals as unknown as Record<string, unknown>).mcp = {
			selectedServerNames: selectedMcpServerNames,
			selectedServers: (selectedMcpServers ?? []).map((s) => ({
				name: s.name,
				url: s.url,
				headers:
					s.headers && s.headers.length > 0
						? Object.fromEntries(s.headers.map((h) => [h.key, h.value]))
						: undefined,
				oauthConnectionId: s.oauthConnectionId,
			})),
		};
	} catch {
		// ignore attachment errors, pipeline will just use env servers
	}

	// Attach user timezone so the tool prompt can include localized time
	if (timezone) {
		(locals as unknown as Record<string, unknown>).timezone = timezone;
	}

	const inputFiles = await Promise.all(
		form
			.getAll("files")
			.filter((entry): entry is File => entry instanceof File && entry.size > 0)
			.map(async (file) => {
				const [type, ...name] = file.name.split(";");

				return {
					type: z.literal("base64").or(z.literal("hash")).parse(type),
					value: await file.text(),
					mime: file.type,
					name: name.join(";"),
				};
			})
	);

	if (usageLimits?.messageLength && (newPrompt?.length ?? 0) > usageLimits.messageLength) {
		error(400, "Message too long.");
	}

	// each file is either:
	// base64 string requiring upload to the server
	// hash pointing to an existing file
	const hashFiles = inputFiles?.filter((file) => file.type === "hash") ?? [];
	const b64Files =
		inputFiles
			?.filter((file) => file.type !== "hash")
			.map((file) => {
				const blob = Buffer.from(file.value, "base64");
				return new File([blob], file.name, { type: file.mime });
			}) ?? [];

	// check sizes
	// todo: make configurable
	if (b64Files.some((file) => file.size > 10 * 1024 * 1024)) {
		error(413, "File too large, should be <10MB");
	}

	const uploadedFiles = await Promise.all(b64Files.map((file) => uploadFile(file, conv))).then(
		(files) => [...files, ...hashFiles]
	);
	const dashboardViews = acceptTrackioViews(rawDashboardViews, conv.messages);
	const paperQuotes = await acceptPaperQuotes(rawPaperQuotes, conv._id);

	// a racing send and a queued start would each save the whole messages array over the other
	const guardTurnStart =
		isMlAssistantConversation(conv) && !resumeElicitationId && !isRetry && !queuedStart;
	const builtOn = conv.messages.at(-1)?.id;
	let releaseTurnStart: (() => Promise<void>) | undefined;

	// we will append tokens to the content of this message
	let messageToWriteToId: Message["id"] | undefined = undefined;
	// used for building the prompt, subtree of the conversation that goes from the latest message to the root
	let messagesForPrompt: Message[] = [];

	let claimedResume: McpElicitation | undefined;
	/** Consumes the claims `settleAnsweredAsks` took, once the save carrying them has landed. */
	let answeredAsksSaved: (() => Promise<void>) | undefined;
	/** marks the reviews detachOpenReviews closed, once the same save has landed */
	let reviewsDetached: (() => Promise<void>) | undefined;

	// before the settle, a refused start must not have withdrawn a review it never saves as detached
	if (guardTurnStart) {
		const { claimTurnStart, TURN_BUSY_MESSAGE } = await import("$lib/server/queuedInputs/drain");
		const claim = await claimTurnStart(convId, "working", builtOn);
		if (!claim) error(409, TURN_BUSY_MESSAGE);
		releaseTurnStart = claim.release;
	}

	// Under the turn start claim, so the switch never lands on a turn that is running. An answered
	// question continues the task that asked it, on the model that task started with.
	if (conv.pendingModel && !resumeElicitationId) {
		try {
			const { applyPendingModel } = await import("$lib/server/conversationSettings");
			await applyPendingModel(conv);
		} catch (err) {
			await releaseTurnStart?.();
			throw err;
		}
	}
	const model = models.find((m) => m.id === conv.model) ?? storedModel;

	// Asks exist only in ML Assistant conversations, so nothing else pays for the lookup.
	if (!resumeElicitationId && isMlAssistantConversation(conv)) {
		try {
			const { settleAnsweredAsks } = await import("$lib/server/generation/askResume");
			answeredAsksSaved = await settleAnsweredAsks(conv);
			// after the settle, so a submit that just landed is answered, not detached
			const { detachOpenReviews } = await import("$lib/server/mlReviews/detach");
			reviewsDetached = await detachOpenReviews(conv);
		} catch (err) {
			await releaseTurnStart?.();
			throw err;
		}
	}

	if (resumeElicitationId) {
		// Before anything is written: an answered question is continued by the server itself,
		// and a client from before that (or a second tab) still asks for the continuation
		// here. Losing the claim means that continuation exists, so this request must not
		// stamp a generation on the message, save over it, or run a second one. The empty
		// stream sends the client to the turn's subscription, which is where the run is.
		const { claimElicitationResume, finishElicitationResume } =
			await import("$lib/server/mcp/elicitation");
		claimedResume = (await claimElicitationResume(convId, resumeElicitationId)) ?? undefined;
		if (!claimedResume) {
			return new Response("", { headers: { "Content-Type": "application/jsonl" } });
		}
		// Continue the assistant message the prompt parked, in place: its tool call and the
		// answer belong to that turn, and a new one would strand them behind an empty user
		// message. Taken from the record rather than the request, or a turn sent while the
		// prompt was open would move the answer onto it.
		const parkedId = claimedResume.pending?.messageId;
		const parked = conv.messages.find((message) => message.id === parkedId);
		if (!parked || parked.from !== "assistant") {
			await finishElicitationResume(claimedResume, { abandoned: "no parked message to resume" });
			error(404, "No parked message to resume");
		}
		messageToWriteToId = parked.id;
		messagesForPrompt = buildSubtree(conv, parked.id);
	} else if (isRetry && messageId) {
		// two cases, if we're retrying a user message with a newPrompt set,
		// it means we're editing a user message
		// if we're retrying on an assistant message, newPrompt cannot be set
		// it means we're retrying the last assistant message for a new answer

		const messageToRetry = conv.messages.find((message) => message.id === messageId);

		if (!messageToRetry) {
			error(404, "Message not found");
		}

		if (messageToRetry.from === "user" && newPrompt) {
			// add a sibling to this message from the user, with the alternative prompt
			// add a children to that sibling, where we can write to
			const newUserMessageId = addSibling(
				conv,
				{
					from: "user",
					content: newPrompt,
					files: uploadedFiles,
					...(messageToRetry.dashboardViews?.length
						? { dashboardViews: messageToRetry.dashboardViews }
						: {}),
					...(messageToRetry.paperQuotes?.length
						? { paperQuotes: messageToRetry.paperQuotes }
						: {}),
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				messageId
			);
			messageToWriteToId = addChildren(
				conv,
				{
					from: "assistant",
					content: "",
					createdAt: new Date(),
					updatedAt: new Date(),
				},
				newUserMessageId
			);
			messagesForPrompt = buildSubtree(conv, newUserMessageId);
		} else if (messageToRetry.from === "assistant") {
			// we're retrying an assistant message, to generate a new answer
			// just add a sibling to the assistant answer where we can write to
			messageToWriteToId = addSibling(
				conv,
				{ from: "assistant", content: "", createdAt: new Date(), updatedAt: new Date() },
				messageId
			);
			messagesForPrompt = buildSubtree(conv, messageId);
			messagesForPrompt.pop(); // don't need the latest assistant message in the prompt since we're retrying it
		}
	} else {
		// just a normal linear conversation, so we add the user message
		// and the blank assistant message back to back
		const newUserMessageId = addChildren(
			conv,
			{
				from: "user",
				content: newPrompt ?? "",
				files: uploadedFiles,
				...(dashboardViews.length ? { dashboardViews } : {}),
				...(paperQuotes.length ? { paperQuotes } : {}),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			messageId
		);

		messageToWriteToId = addChildren(
			conv,
			{
				from: "assistant",
				content: "",
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			newUserMessageId
		);
		// build the prompt from the user message
		messagesForPrompt = buildSubtree(conv, newUserMessageId);
	}

	const messageToWriteTo = conv.messages.find((message) => message.id === messageToWriteToId);
	if (!messageToWriteTo) {
		await releaseTurnStart?.();
		error(500, "Failed to create message");
	}
	if (queuedStart && messageId) {
		const parent = conv.messages.find((message) => message.id === messageId);
		if (parent?.from === "assistant") {
			messageToWriteTo.queuedContinuationOf = parent.queuedContinuationOf ?? parent.id;
		}
	}
	restoreRunningShape(messageToWriteTo);
	if (messagesForPrompt.length === 0) {
		await releaseTurnStart?.();
		error(500, "Failed to create prompt");
	}

	// The stamp is what tells a reader a log exists; every run records one.
	const effectiveGenerationId = generationId ?? randomUUID();
	messageToWriteTo.generationId = effectiveGenerationId;
	stampMlHarness(messageToWriteTo, conv, model);

	try {
		// A conversation stored with inline tool images can be too big to take this write.
		await offloadStoredToolImages(convId, conv.messages);

		// update the conversation with the new messages
		// The title is left alone here: this copy was read when the request started,
		// and a rename saved since then must not be overwritten (#2833).
		await collections.conversations.updateOne(
			{ _id: convId },
			{ $set: { messages: conv.messages, updatedAt: new Date() } }
		);
		await answeredAsksSaved?.();
		await reviewsDetached?.();
	} catch (err) {
		await releaseTurnStart?.();
		throw err;
	}

	let doneStreaming = false;
	let clientDetached = false;

	let lastTokenTimestamp: undefined | Date = undefined;
	let firstTokenObserved = false;
	const metricsEnabled = MetricsServer.isEnabled();
	const metrics = metricsEnabled ? MetricsServer.getMetrics() : undefined;
	const metricsModelId = model.id ?? model.name ?? conv.model;
	const metricsLabels = { model: metricsModelId };

	let generationWriter: GenerationWriter | undefined;

	// Title this run believes is stored. Saves only write the title while the stored
	// title still matches it, so a rename made while the reply streams survives (#2833).
	let expectedStoredTitle = conv.title;
	const persistTitleIfUnchanged = async (title: string) => {
		const result = await collections.conversations.updateOne(
			{ _id: convId, title: expectedStoredTitle },
			{ $set: { title, updatedAt: new Date() } }
		);
		if (result.matchedCount > 0) {
			expectedStoredTitle = title;
		}
		// Otherwise the stored title changed underneath this run (a rename): keep it.
		// expectedStoredTitle stays as it was, so later saves from this run keep
		// failing the same check instead of writing over the rename.
	};

	const persistConversation = async () => {
		// This rewrites the whole messages array, so stamp materializedSeq from the same
		// synchronous instant as the content below, or a reader resumes from a stale point
		// and replays text the message already contains.
		if (generationWriter && messageToWriteTo) {
			messageToWriteTo.materializedSeq = generationWriter.currentSeq();
		}
		const messagesForSave = conv.messages.map(messageForStorage);

		await collections.conversations.updateOne(
			{ _id: convId },
			{ $set: { messages: messagesForSave, updatedAt: new Date() } }
		);
		if (conv.title !== expectedStoredTitle) {
			await persistTitleIfUnchanged(conv.title);
		}
	};

	const abortRegistry = AbortRegistry.getInstance();

	// we now build the stream
	const stream = new ReadableStream({
		async start(controller) {
			const conversationKey = convId.toString();
			const ctrl = new AbortController();
			abortRegistry.register(conversationKey, ctrl);

			// Cross-pod and pre-first-token abort path. The in-process registry
			// only works when the stop request lands on this pod, and the cached
			// AbortedGenerations map is only consulted between tokens — useless
			// while awaiting the first token of a slow (e.g. reasoning) model.
			// Poll the marker collection directly and abort the upstream request
			// as soon as a stop is observed. Pre-flight deleted any stale marker,
			// so marker presence means a stop for this generation.
			const abortMarkerWatcher = setInterval(() => {
				collections.abortedGenerations
					.findOne({ conversationId: convId })
					.then((marker) => {
						if (marker && !ctrl.signal.aborted) {
							logger.info(
								{ conversationId: conversationKey },
								"Stop marker observed; aborting generation"
							);
							ctrl.abort();
						}
						if (marker || ctrl.signal.aborted) {
							clearInterval(abortMarkerWatcher);
						}
					})
					.catch(() => {
						// transient DB error; the next tick retries
					});
			}, 300);

			const writer = await createGenerationWriter({
				generationId: effectiveGenerationId,
				conversationId: convId,
				messageId: messageToWriteTo.id,
				continueFromSeq: messageToWriteTo.materializedSeq,
				userId: locals.user?._id,
				sessionId: locals.sessionId,
				snapshot: () => ({
					content: messageToWriteTo.content,
					reasoning: messageToWriteTo.reasoning,
					files: messageToWriteTo.files,
					routerMetadata: messageToWriteTo.routerMetadata,
					updates: compressUpdatesForStorage(messageToWriteTo.updates),
				}),
			}).finally(() => releaseTurnStart?.());
			generationWriter = writer;

			let finalAnswerReceived = false;
			// A turn can end having produced no text and still have done something —
			// a tool call that parked the turn is the case that matters. Without this
			// the no-output guard below calls that an error and persists it as one.
			let sawToolCall = false;
			let abortedByUser = false;
			let finishedStatusSent = false;

			messageToWriteTo.updates ??= [];
			async function update(event: MessageUpdate) {
				if (!messageToWriteTo || !conv) {
					throw Error("No message or conversation to write events to");
				}

				if (
					event.type === MessageUpdateType.Elicitation &&
					event.subtype === MessageElicitationUpdateType.Request
				) {
					showedPrompt = true;
				}

				if (
					event.type === MessageUpdateType.Status &&
					event.status === MessageUpdateStatus.Finished
				) {
					finishedStatusSent = true;
				}

				if (event.type === MessageUpdateType.Tool && event.subtype === MessageToolUpdateType.Call) {
					sawToolCall = true;
				}

				// Add token to content or skip if empty
				const applied = applyUpdateToMessage(event, {
					message: messageToWriteTo,
					conv,
					initialContent: initialMessageContent,
					isRouterModel: Boolean(model?.isRouter),
				});
				// An empty stream token is not an event: it reaches neither the log,
				// the client, nor the message.
				if (applied.skipped) return;

				if (applied.titleChanged && conv) {
					await persistTitleIfUnchanged(conv.title);
				}
				if (applied.finalAnswerReceived) finalAnswerReceived = true;

				if (metricsEnabled && metrics) {
					if (event.type === MessageUpdateType.Stream) {
						const now = Date.now();
						metrics.model.tokenCountTotal.inc(metricsLabels);

						if (!firstTokenObserved) {
							metrics.model.timeToFirstToken.observe(metricsLabels, now - promptedAt.getTime());
							firstTokenObserved = true;
						}

						const previousTimestamp = lastTokenTimestamp
							? lastTokenTimestamp.getTime()
							: promptedAt.getTime();
						metrics.model.timePerOutputToken.observe(metricsLabels, now - previousTimestamp);
						lastTokenTimestamp = new Date();
					} else if (event.type === MessageUpdateType.FinalAnswer) {
						metrics.model.latency.observe(metricsLabels, Date.now() - promptedAt.getTime());
					}
				} else if (event.type === MessageUpdateType.Stream) {
					lastTokenTimestamp = new Date();
				}

				// Before the padding below rewrites `event`: the log stores what was
				// actually generated, not the padded wire form. Without this the
				// reattach endpoint has no events to replay and materializedSeq never
				// advances past zero.
				writer.push(event);

				// Avoid remote keylogging attack executed by watching packet lengths
				// by padding the text with null chars to a fixed length
				// https://cdn.arstechnica.net/wp-content/uploads/2024/03/LLM-Side-Channel.pdf
				if (event.type === MessageUpdateType.Stream) {
					event = { ...event, token: event.token.padEnd(16, "\0") };
				}

				const enqueueUpdate = async () => {
					if (clientDetached) return;
					try {
						controller.enqueue(JSON.stringify(event) + "\n");
						if (event.type === MessageUpdateType.FinalAnswer) {
							controller.enqueue(" ".repeat(4096));
						}
					} catch (err) {
						clientDetached = true;
						logger.info(
							{ conversationId: convId.toString() },
							"Client detached during message streaming"
						);
					}
				};

				await enqueueUpdate();
			}

			let hasError = false;
			// A run that ends showing a prompt produced no answer on purpose.
			let showedPrompt = false;
			const initialMessageContent = messageToWriteTo.content;

			// Emit the streamed-so-far text as an interrupted final answer. The
			// stopping client freezes its UI at the Stop click and reports its
			// stop point on the abort marker, while tokens keep arriving here
			// until the marker is observed (longer still when the stop request
			// was delayed or retried). Clamp the text back to the stop point so
			// the message persists exactly as the user last saw it instead of
			// "growing back" on the next sync.
			const emitInterruptedFinalAnswer = async () => {
				const marker = await collections.abortedGenerations
					.findOne({ conversationId: convId })
					.catch(() => null);
				messageToWriteTo.content = clampStoppedContent({
					content: messageToWriteTo.content,
					initialLength: initialMessageContent.length,
					generationId,
					marker,
				});
				await update({
					type: MessageUpdateType.FinalAnswer,
					text: messageToWriteTo.content.slice(initialMessageContent.length),
					interrupted: true,
				});
			};

			// This producer holds the turn from here: record it and say so in-band.
			// The wait/ask tools move the state on mid-run when they park, and the
			// terminal write below is a CAS that leaves such a park standing.
			const turnKey = {
				conversationId: convId,
				messageId: messageToWriteTo.id,
				producerId: effectiveGenerationId,
				...(locals.user?._id ? { userId: locals.user._id } : {}),
				...(locals.sessionId ? { sessionId: locals.sessionId } : {}),
			};
			await update(await turnRunning(turnKey));

			try {
				// Fetch user settings once for all overrides and billing org
				const userSettings = await collections.settings.findOne(authCondition(locals));

				// an automation with no bill-to bills its owner, not the org their browser has selected
				const billTo =
					conv.billTo ??
					(conv.automationId
						? undefined
						: {
								organization: userSettings?.billingOrganization,
								resourceGroup: userSettings?.billingResourceGroup,
							});
				locals.billingOrganization = billTo?.organization;
				locals.billingResourceGroup = billTo?.resourceGroup;

				let parkedAgain = false;
				if (resumeElicitationId) {
					const { resumeParkedToolCall } = await import("$lib/server/mcp/resumeElicitation");
					const outcome = await resumeParkedToolCall({
						conversationId: convId,
						elicitationId: resumeElicitationId,
						claimed: claimedResume,
						generationId: effectiveGenerationId,
						extraServers: (locals as unknown as { mcp?: { selectedServers?: McpServerConfig[] } })
							?.mcp?.selectedServers,
						signal: ctrl.signal,
						mayPark: true,
					});
					logger.info(
						{
							conversationId: id,
							resumed: outcome.resumed,
							parkedAgain: outcome.parkedAgain,
							reason: outcome.reason,
						},
						"[mcp] resuming a parked tool call"
					);
					for (const event of outcome.updates) await update(event);
					parkedAgain = outcome.parkedAgain === true;
					// Stored before the model is called, then the claim consumed as its own
					// write. A run that dies past here is an ordinary interrupted turn whose
					// history holds the answer; tying the claim to the final save instead is
					// what let a failed save resume one parked wait three times.
					if (claimedResume) {
						const { finishElicitationResume } = await import("$lib/server/mcp/elicitation");
						await persistConversation();
						await finishElicitationResume(claimedResume);
					}
				}

				const ctx: TextGenerationContext = {
					model,
					endpoint: await model.getEndpoint(),
					conv,
					messages: messagesForPrompt,
					assistant: undefined,
					promptedAt,
					ip: getClientAddress(),
					username: locals.user?.username,
					// Force-enable multimodal/tools if user settings say so for this model.
					// On HuggingChat capability comes from the upstream router, so any stored
					// per-user overrides are ignored — existing entries don't keep applying.
					forceMultimodal:
						!config.isHuggingChat && Boolean(userSettings?.multimodalOverrides?.[model.id]),
					forceTools: !config.isHuggingChat && Boolean(userSettings?.toolsOverrides?.[model.id]),
					...requestProvider(model, conv, userSettings?.providerOverrides),
					// Thinking-effort override (only forwarded for reasoning-capable models;
					// per-user override can force-enable on self-hosted). The ML Assistant
					// preset pins its own effort here rather than writing the user's saved
					// setting, so the mode never outlives the conversation it belongs to.
					reasoningEffort:
						(userSettings?.reasoningOverrides?.[model.id] ?? model.supportsReasoning)
							? isMlAssistantConversation(conv)
								? ML_ASSISTANT_EFFORT
								: userSettings?.reasoningEffortOverrides?.[model.id]
							: undefined,
					reasoningOverride: userSettings?.reasoningOverrides?.[model.id],
					// Artifacts aren't provider-determined, so the per-model user
					// override applies on HuggingChat too
					artifactsOverride: userSettings?.artifactsOverrides?.[model.id],
					locals,
					abortController: ctrl,
					generationId: effectiveGenerationId,
					messageId: messageToWriteTo.id,
				};
				// run the text generation and send updates to the client. Skipped when the
				// resumed call asked something else: the model has no round to answer yet.
				if (!parkedAgain) {
					for await (const event of textGeneration(ctx)) await update(event);
				}
				if (ctrl.signal.aborted) {
					abortedByUser = true;
				}
				if (abortedByUser && !finalAnswerReceived) {
					await emitInterruptedFinalAnswer();
				}
			} catch (e) {
				const err = e as Error;
				const isAbortError =
					err?.name === "AbortError" ||
					err?.name === "APIUserAbortError" ||
					// The OpenAI SDK's APIUserAbortError keeps name "Error", so
					// match the class name too
					err?.constructor?.name === "APIUserAbortError" ||
					err?.message === "Request was aborted.";
				if (isAbortError || ctrl.signal.aborted) {
					abortedByUser = true;
					logger.info({ conversationId: conversationKey }, "Generation aborted by user");
					if (!finalAnswerReceived) {
						await emitInterruptedFinalAnswer();
					}
				} else {
					hasError = true;
					// Extract status code if available from HTTPError or APIError
					const errObj = err as unknown as Record<string, unknown>;
					const statusCode =
						(typeof errObj.statusCode === "number" ? errObj.statusCode : undefined) ||
						(typeof errObj.status === "number" ? errObj.status : undefined);
					const errorCode = upstreamErrorCode(err);
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: err.message,
						...(statusCode && { statusCode }),
						...(errorCode && { errorCode }),
					});
					logger.error(err, "Error in conversation stream");
					if (locals.user && isOutOfCredits(statusCode, errorCode)) {
						await markOutOfCredits(locals.user._id, locals.billingOrganization);
					}
				}
			} finally {
				// check if no output was generated
				if (
					!hasError &&
					!abortedByUser &&
					!showedPrompt &&
					!sawToolCall &&
					messageToWriteTo.content === initialMessageContent
				) {
					hasError = true;
					logger.warn(
						{
							conversationId: conversationKey,
							updatesCount: messageToWriteTo.updates?.length ?? 0,
							filesCount: messageToWriteTo.files?.length ?? 0,
							reasoningLen: messageToWriteTo.reasoning?.length ?? 0,
							initialLen: initialMessageContent.length,
							finalLen: messageToWriteTo.content.length,
						},
						"No output generated after streaming; emitting error status"
					);
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: "No output was generated. Something went wrong.",
					});
				}
			}

			if (!hasError && !finishedStatusSent) {
				await update({
					type: MessageUpdateType.Status,
					status: MessageUpdateStatus.Finished,
				});
			}
			if (!hasError && !abortedByUser && locals.user) {
				await clearOutOfCredits(locals.user._id);
			}

			// CAS: misses when a park moved the state on mid-run, and the parked
			// state (waiting / awaiting_input) stands — nothing is emitted.
			const endedUpdate = await turnEnded(turnKey, {
				failed: hasError,
				...(hasError ? { error: "The turn ended on an error." } : {}),
			});
			if (endedUpdate) await update(endedUpdate);

			// The run's timers must stop however the final save goes: before this, a
			// save MongoDB refused left the writer materialising onto the oversized
			// conversation every few seconds, and its heartbeat kept the run looking
			// alive to the reaper, until the process restarted.
			let saveError: unknown;
			try {
				await persistConversation();
			} catch (err) {
				saveError = err;
				hasError = true;
				if (isDocumentTooLarge(err)) {
					logger.error(
						{ err, conversationId: conversationKey },
						"Conversation too large to save; ending the turn"
					);
					await update({
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: TOO_LARGE_ERROR,
					}).catch(() => {});
				}
			}
			try {
				await writer.finish({
					status: hasError ? "error" : abortedByUser ? "interrupted" : "completed",
				});
			} finally {
				clearInterval(abortMarkerWatcher);
				abortRegistry.unregister(conversationKey, ctrl);
			}
			if (saveError && !isDocumentTooLarge(saveError)) throw saveError;
			if (endedUpdate && isMlAssistantConversation(conv)) {
				const { kickQueuedTurn } = await import("$lib/server/queuedInputs/drain");
				kickQueuedTurn(convId);
			}

			// Consume the stop marker once the stop has been honored and the
			// interrupted state persisted. Markers are conversation-scoped, so a
			// leftover would trip the watcher of the next generation; consuming
			// here (instead of unconditionally deleting in pre-flight) keeps
			// markers alive long enough for concurrent in-flight generations to
			// observe them.
			if (abortedByUser) {
				await collections.abortedGenerations
					.deleteOne({ conversationId: convId })
					.catch((err) => logger.warn(err, "Failed to consume stop marker"));
			}

			// used to detect if cancel() is called bc of interrupt or just because the connection closes
			doneStreaming = true;
			if (!clientDetached) {
				controller.close();
			}
		},
		async cancel() {
			if (doneStreaming) return;
			clientDetached = true;
			await persistConversation();
		},
	});

	if (metricsEnabled && metrics) {
		metrics.model.messagesTotal.inc(metricsLabels);
	}

	// Todo: maybe we should wait for the message to be saved before ending the response - in case of errors
	return new Response(stream, {
		headers: {
			"Content-Type": "application/jsonl",
		},
	});
}
