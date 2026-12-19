<script lang="ts">
	import ChatWindow from "$lib/components/chat/ChatWindow.svelte";
	import { consumePendingFiles } from "$lib/utils/pendingFiles";
	import { isAborted } from "$lib/stores/isAborted";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import { page } from "$app/state";
	import { beforeNavigate, replaceState } from "$app/navigation";
	import { UrlDependency } from "$lib/types/UrlDependency";
	import { safeInvalidate } from "$lib/utils/safeInvalidate";
	import { base } from "$app/paths";
	import { ERROR_MESSAGES, error } from "$lib/stores/errors";
	import { findCurrentModel } from "$lib/utils/models";
	import type { Message } from "$lib/types/Message";
	import type { TrackioDashboardView } from "$lib/utils/trackioView";
	import type { PaperQuote } from "$lib/utils/paper";
	import { saveComposerDraft, takeComposerDraft } from "$lib/stores/composerDrafts";
	import { useConversationsStore } from "$lib/stores/conversations.svelte";
	import file2base64 from "$lib/utils/file2base64";
	import { addChildren } from "$lib/utils/tree/addChildren";
	import { addSibling } from "$lib/utils/tree/addSibling";
	import { fetchMessageUpdates, resolveStreamingMode } from "$lib/utils/messageUpdates";
	import { elicitationToResume } from "$lib/stores/elicitationResume";
	import { consumeMessageUpdates } from "$lib/utils/consumeMessageUpdates";
	import { consumeReattachStream } from "$lib/utils/consumeReattachStream";
	import { v4 } from "uuid";
	import { useSettingsStore } from "$lib/stores/settings.js";
	import { enabledServers, mcpServersLoaded, effectiveServerHeaders } from "$lib/stores/mcpServers";
	import { get } from "svelte/store";
	import { browser } from "$app/environment";
	import { ReattachClosedError, reattachStream } from "$lib/utils/reattachStream";
	import {
		isTransportFailure,
		reconnectAction,
		reconnectBackoffMs,
		waitUntilReachable,
	} from "$lib/utils/streamReconnect";
	import type { TreeNode, TreeId } from "$lib/utils/tree/tree";
	import "katex/dist/katex.min.css";
	import { updateDebouncer } from "$lib/utils/updates.js";
	import OutOfCreditsModal from "$lib/components/OutOfCreditsModal.svelte";
	import { isOutOfCredits, paymentErrorNotice } from "$lib/utils/paymentErrors";
	import { outOfCredits } from "$lib/stores/outOfCredits";
	import { loading } from "$lib/stores/loading.js";
	import { streamStart } from "$lib/utils/haptics";
	import { requireAuthUser } from "$lib/utils/auth.js";
	import {
		isAssistantGenerationTerminal,
		isConversationGenerationActive,
		isTurnSubscribable,
	} from "$lib/utils/generationState";
	import { restoreRunningShape } from "$lib/utils/messageShape";
	import { noteServerNow } from "$lib/utils/clockSkew.svelte";
	import { useAPIClient, handleResponse } from "$lib/APIClient";
	import SharePreviewTags from "$lib/components/SharePreviewTags.svelte";
	import { mlAssistant } from "$lib/stores/mlAssistant.svelte";
	import { queuedInputs } from "$lib/stores/queuedInputs.svelte";
	import { ML_ASSISTANT_MODE } from "$lib/utils/mlAssistantFlag";
	import { planStepsToMlSteps } from "$lib/utils/planProgress";
	import { createTurnSettlement } from "$lib/utils/turnSettlement";

	let { data } = $props();

	// Obtain the conversations store during component init (context must be read
	// synchronously, not inside async callbacks or event handlers).
	const convsStore = useConversationsStore();

	let convId = $derived(page.params.id ?? "");
	let pending = $state(false);
	/** A resumed call streams into the message that parked, so it needs no placeholder. */
	let resuming = $state(false);
	let initialRun = true;
	let showOutOfCreditsModal = $state(false);
	let outOfCreditsModel: { id: string; providerOverride?: string } | undefined = $state();

	function showPaymentError(update: { statusCode?: number; errorCode?: string }): boolean {
		if (update.statusCode !== 402) return false;
		if (isOutOfCredits(update.statusCode, update.errorCode)) {
			$outOfCredits = { billingOrganization: $settings.billingOrganization };
			outOfCreditsModel = failedModel();
			showOutOfCreditsModal = true;
		} else {
			$error = paymentErrorNotice(update.errorCode) ?? "An error has occurred";
		}
		return true;
	}

	/** omni only routes to its models default providers */
	function failedModel(): { id: string; providerOverride?: string } | undefined {
		const current = findCurrentModel(data.models, data.oldModels, data.model);
		if (!current) return undefined;
		if (!current.isRouter) {
			return { id: current.id, providerOverride: $settings.providerOverrides?.[current.id] };
		}
		const routed = messagesPath.findLast((msg) => msg.routerMetadata?.model)?.routerMetadata;
		return routed ? { id: routed.model } : undefined;
	}
	// Conversation-scoped stop tombstone. A boolean reset on page.params.id
	// changes resurrects the generating UI: invalidation reassigns page.params,
	// which clears the flag while the stopped conversation's snapshot is still
	// non-terminal, flipping $loading back on. Keying the tombstone by
	// conversation id makes it survive invalidations; it expires when a new
	// generation starts in this conversation.
	let stopRequestedFor: string | null = $state(null);
	let stopRequestPromise: Promise<void> | undefined;
	const turnSettlement = createTurnSettlement();
	let waitingToSend = $state(false);
	// Id of the generation run this tab started, sent with the generation
	// request and echoed in the stop request so the server can clamp the
	// persisted text to the stop point of the run it belongs to.
	let activeGenerationId: string | undefined;
	// True while writeMessage runs; lets the generation-state effect skip the
	// snapshot-staleness check for the generation streaming in this very tab.
	let writeMessageInFlight = false;
	let messageUpdatesAbortController = new AbortController();
	// Active reattach to a run this tab did not start. Aborted on navigation, stop, and
	// conversation change.
	let reattachController: AbortController | undefined;
	let resubscribeReattach: (() => void) | undefined;
	// Consecutive reattach connections the server refused; paces the next attempt.
	let reattachFailures = 0;
	let resyncController: AbortController | undefined;
	let retryResyncNow: (() => void) | undefined;
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	// Tab visible, bfcache restore and network back tend to fire together on wake-up.
	const RECONNECT_DEBOUNCE_MS = 300;

	// This page is reused across conversations, so the composer is swapped on
	// every switch.
	const initialDraft = takeComposerDraft(untrack(() => convId));
	let draft = $state(initialDraft.draft);
	let files: File[] = $state(initialDraft.files);
	let dashboardViews: TrackioDashboardView[] = $state(initialDraft.dashboardViews);
	let paperQuotes: PaperQuote[] = $state(initialDraft.paperQuotes);
	let composerFor = untrack(() => convId);

	function stashComposer(conversationId: string) {
		saveComposerDraft(conversationId, {
			draft,
			files: [...files],
			dashboardViews: [...dashboardViews],
			paperQuotes: [...paperQuotes],
		});
	}

	$effect(() => {
		const id = convId;
		untrack(() => {
			if (id === composerFor) return;
			stashComposer(composerFor);
			({ draft, files, dashboardViews, paperQuotes } = takeComposerDraft(id));
			composerFor = id;
		});
	});

	onDestroy(() => stashComposer(composerFor));

	function createMessagesPath<T>(messages: TreeNode<T>[], msgId?: TreeId): TreeNode<T>[] {
		if (initialRun) {
			if (!msgId && page.url.searchParams.get("leafId")) {
				msgId = page.url.searchParams.get("leafId") as string;
				page.url.searchParams.delete("leafId");
			}
			if (!msgId && browser && localStorage.getItem("leafId")) {
				msgId = localStorage.getItem("leafId") as string;
			}
			initialRun = false;
		}

		const msg = messages.find((msg) => msg.id === msgId) ?? messages.at(-1);
		if (!msg) return [];
		// ancestor path
		const { ancestors } = msg;
		const path = [];
		if (ancestors?.length) {
			for (const ancestorId of ancestors) {
				const ancestor = messages.find((msg) => msg.id === ancestorId);
				if (ancestor) {
					path.push(ancestor);
				}
			}
		}

		// push the node itself in the middle
		path.push(msg);

		// children path
		let childrenIds = msg.children;
		while (childrenIds?.length) {
			let lastChildId = childrenIds.at(-1);
			const lastChild = messages.find((msg) => msg.id === lastChildId);
			if (lastChild) {
				path.push(lastChild);
			}
			childrenIds = lastChild?.children;
		}

		return path;
	}

	function createMessagesAlternatives<T>(messages: TreeNode<T>[]): TreeId[][] {
		const alternatives = [];
		for (const message of messages) {
			if (message.children?.length) {
				alternatives.push(message.children);
			}
		}
		return alternatives;
	}

	// this function is used to send new message to the backends
	$effect(() => {
		const pending = $elicitationToResume;
		// Left alone when it belongs elsewhere: the conversation it came from picks it up
		// when it is next open, rather than this one resuming a stranger's tool call.
		if (!pending || pending.conversationId !== convId || $loading) return;
		elicitationToResume.set(null);
		// The turn that asked: another may have been sent while the prompt was open.
		void writeMessage({
			resumeElicitationId: pending.elicitationId,
			...(pending.messageId ? { messageId: pending.messageId } : {}),
		});
	});

	async function writeMessage({
		prompt,
		messageId,
		isRetry = false,
		resumeElicitationId,
	}: {
		prompt?: string;
		messageId?: ReturnType<typeof v4>;
		isRetry?: boolean;
		resumeElicitationId?: string;
	}): Promise<void> {
		const startConvId = convId;
		// Snapshot per-send attachments synchronously before any await (including
		// waiting for a previous turn to settle): ChatWindow.sendFixRequest()
		// temporarily empties files, dashboardViews, and paperQuotes around
		// onmessage() and restores them immediately when onmessage returns.
		// A retry or elicitation resume does not attach composer items.
		const sentFiles: File[] = isRetry || resumeElicitationId ? [] : [...(files ?? [])];
		const sentViews: TrackioDashboardView[] =
			isRetry || resumeElicitationId ? [] : $state.snapshot(dashboardViews);
		const sentQuotes: PaperQuote[] =
			isRetry || resumeElicitationId ? [] : $state.snapshot(paperQuotes);
		// If a previous turn in this conversation is still settling (e.g. finishing
		// stop-generating and refreshing canonical server message IDs after Stop),
		// wait for the refreshed conversation before choosing the parent message ID
		// or mutating local state.
		const pendingStop = stopRequestedFor === startConvId ? stopRequestPromise : undefined;
		const hasSettlingWork = turnSettlement.hasActive(startConvId) || pendingStop !== undefined;
		if (hasSettlingWork) {
			waitingToSend = true;
			$loading = true;
			let settled = true;
			try {
				settled = await turnSettlement.waitForSettled(startConvId, pendingStop);
			} finally {
				waitingToSend = false;
			}
			if (!settled || convId !== startConvId) {
				if (
					!settled &&
					prompt &&
					!isRetry &&
					!resumeElicitationId &&
					convId === startConvId &&
					!draft
				) {
					draft = prompt;
				}
				if (!isConversationGenerationActive(messages)) {
					$loading = false;
				}
				return;
			}
		}

		// Resolve the default parent ID after any post-stop refresh has synced
		// server IDs into `messages`, never from a client-only optimistic ID.
		const resolvedMessageId = messageId ?? messagesPath.at(-1)?.id ?? undefined;
		const turn = turnSettlement.begin(startConvId);

		let streamedMessage: Message | undefined;
		let postLostInTransit = false;
		// The POST went away while the turn was (or may be) still running: the run carries
		// on server-side, so this is a lost transport, not an ended or failed turn.
		const droppedMidTurn = () =>
			!$isAborted &&
			(postLostInTransit ||
				(streamedMessage !== undefined && !isAssistantGenerationTerminal(streamedMessage)));
		try {
			stopRequestedFor = null;
			$isAborted = false;
			$loading = true;
			pending = true;
			resuming = Boolean(resumeElicitationId);
			writeMessageInFlight = true;
			// This tab may hold an open turn subscription (e.g. through an
			// awaiting-input park it is now answering). The POST response will
			// carry the continuation's updates; keeping the subscription too
			// would apply every event twice.
			reattachController?.abort();
			reattachController = undefined;
			resyncController?.abort();
			// A new turn must not inherit the refusals of the one before it.
			reattachFailures = 0;
			// Create the controller before any await: a Stop click during file
			// encoding or MCP hydration must abort THIS request, not whichever
			// stale controller a previous generation left behind.
			messageUpdatesAbortController = new AbortController();
			activeGenerationId = v4();
			const base64Files = await Promise.all(
				sentFiles.map((file) =>
					file2base64(file).then((value) => ({
						type: "base64" as const,
						value,
						mime: file.type,
						name: file.name,
					}))
				)
			);

			let messageToWriteToId: Message["id"] | undefined = undefined;
			// used for building the prompt, subtree of the conversation that goes from the latest message to the root

			if (resumeElicitationId && resolvedMessageId) {
				// Continue the parked assistant message in place — mirrors the server, which
				// writes back into it rather than starting a turn.
				messageToWriteToId = resolvedMessageId;
			} else if (isRetry && resolvedMessageId) {
				// two cases, if we're retrying a user message with a newPrompt set,
				// it means we're editing a user message
				// if we're retrying on an assistant message, newPrompt cannot be set
				// it means we're retrying the last assistant message for a new answer

				const messageToRetry = messages.find((message) => message.id === resolvedMessageId);

				if (!messageToRetry) {
					$error = "Message not found";
				}

				if (messageToRetry?.from === "user" && prompt) {
					// add a sibling to this message from the user, with the alternative prompt
					// add a children to that sibling, where we can write to
					const newUserMessageId = addSibling(
						{
							messages,
							rootMessageId,
						},
						{
							from: "user",
							content: prompt,
							files: messageToRetry.files,
							// The server keeps the edited message's views; so does this copy.
							...(messageToRetry.dashboardViews?.length
								? { dashboardViews: messageToRetry.dashboardViews }
								: {}),
							...(messageToRetry.paperQuotes?.length
								? { paperQuotes: messageToRetry.paperQuotes }
								: {}),
						},
						resolvedMessageId
					);
					messageToWriteToId = addChildren(
						{
							messages,
							rootMessageId,
						},
						{ from: "assistant", content: "" },
						newUserMessageId
					);
				} else if (messageToRetry?.from === "assistant") {
					// we're retrying an assistant message, to generate a new answer
					// just add a sibling to the assistant answer where we can write to
					messageToWriteToId = addSibling(
						{
							messages,
							rootMessageId,
						},
						{ from: "assistant", content: "" },
						resolvedMessageId
					);
				}
			} else {
				// just a normal linear conversation, so we add the user message
				// and the blank assistant message back to back
				const newUserMessageId = addChildren(
					{
						messages,
						rootMessageId,
					},
					{
						from: "user",
						content: prompt ?? "",
						files: base64Files,
						...(sentViews.length ? { dashboardViews: sentViews } : {}),
						...(sentQuotes.length ? { paperQuotes: sentQuotes } : {}),
					},
					resolvedMessageId
				);

				if (!rootMessageId) {
					rootMessageId = newUserMessageId;
				}

				messageToWriteToId = addChildren(
					{
						messages,
						rootMessageId,
					},
					{
						from: "assistant",
						content: "",
					},
					newUserMessageId
				);
			}

			const userMessage = messages.find((message) => message.id === resolvedMessageId);
			const messageToWriteTo = messages.find((message) => message.id === messageToWriteToId);
			if (!messageToWriteTo) {
				throw new Error("Message to write to not found");
			}
			// the server does the same, updates stream against the content it continues
			restoreRunningShape(messageToWriteTo);

			const streamingMode = resolveStreamingMode($settings);

			// Wait for the MCP store to hydrate before sending so the server receives
			// the user's exact selection. Sending [] before the base server list is
			// fetched filters env servers to nothing; omitting the field would skip
			// any explicit opt-outs the user saved in localStorage.
			if (!get(mcpServersLoaded)) {
				await new Promise<void>((resolve) => {
					let unsub: (() => void) | undefined;
					unsub = mcpServersLoaded.subscribe((loaded) => {
						if (loaded) {
							// unsub may still be undefined if subscribe fires synchronously
							unsub?.();
							resolve();
						}
					});
				});
			}

			const messageUpdatesIterator = await fetchMessageUpdates(
				startConvId,
				{
					base,
					inputs: prompt,
					messageId: resolvedMessageId,
					isRetry,
					...(resumeElicitationId ? { resumeElicitationId } : {}),
					generationId: activeGenerationId,
					files: isRetry ? userMessage?.files : base64Files,
					dashboardViews: sentViews,
					paperQuotes: sentQuotes,
					selectedMcpServerNames: $enabledServers.map((s) => s.name),
					selectedMcpServers: $enabledServers.map((s) => ({
						name: s.name,
						url: s.url,
						headers: effectiveServerHeaders(s),
						oauthConnectionId: s.oauth?.connectionId,
					})),
					timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
					streamingMode,
				},
				messageUpdatesAbortController.signal
			).catch((err) => {
				// A user abort rejects the fetch; that is not an error worth a toast
				if (!$isAborted && !(err instanceof DOMException && err.name === "AbortError")) {
					// The toast stays: the send may really have failed. But the server persists
					// the turn before it answers, so it may also be running with nobody watching,
					// and the plain reload below would redirect home while the network is down.
					postLostInTransit = isTransportFailure(err);
					error.set(err.message);
				}
			});
			if (messageUpdatesIterator === undefined) {
				if (
					prompt &&
					!isRetry &&
					!resumeElicitationId &&
					!$isAborted &&
					!postLostInTransit &&
					convId === startConvId &&
					!draft
				) {
					draft = prompt;
				}
				return;
			}

			// Clear only attachments this send actually consumed: a direct fix
			// request (artifact "ask to fix") empties `files` around its call and
			// restores the user's queued attachments right after, and an
			// unconditional clear here would wipe that restored queue.
			if (base64Files.length > 0) files = [];
			if (sentViews.length > 0) dashboardViews = [];
			if (sentQuotes.length > 0) paperQuotes = [];

			streamedMessage = messageToWriteTo;
			await consumeMessageUpdates(messageUpdatesIterator, messageToWriteTo, {
				streamingMode,
				maxUpdateTime: updateDebouncer.maxUpdateTime,
				isAborted: () => $isAborted,
				onAbort: () => messageUpdatesAbortController.abort(),
				onStreamStart: () => {
					$outOfCredits = null;
					if (pending) streamStart();
					pending = false;
					resuming = false;
				},
				onTitle: (title) => convsStore.update(convId, { title }),
				onPlan: (update) => {
					if (ML_ASSISTANT_MODE)
						mlAssistant.setPlan(planStepsToMlSteps(update.steps), update.version);
				},
				onBudget: (update) => {
					if (ML_ASSISTANT_MODE) {
						mlAssistant.setBudget({
							totalMicroUsd: update.totalMicroUsd,
							spentMicroUsd: update.spentMicroUsd,
							reservedMicroUsd: update.reservedMicroUsd,
						});
					}
				},
				onTurnState: (update) => {
					noteServerNow(update.serverNow);
				},
				onError: (update) => {
					if (showPaymentError(update)) return;
					if (
						update.statusCode === 401 &&
						typeof update.message === "string" &&
						/oauth authorization|has been revoked|requested scopes/i.test(update.message)
					) {
						// The stored OAuth token was revoked or no longer matches scopes.
						// Restart the OAuth flow and return to this conversation afterwards.
						const next = encodeURIComponent(`${base}/conversation/${convId}`);
						window.location.assign(`${base}/login?next=${next}`);
					} else {
						$error = update.message ?? "An error has occurred";
					}
				},
			});
		} catch (err) {
			if ($isAborted || (err instanceof DOMException && err.name === "AbortError")) {
				// User-initiated abort, not an error
			} else if (droppedMidTurn()) {
				// Recovered in the finally block; a toast would report a failure that isn't one.
			} else if (err instanceof Error && err.message.includes("overloaded")) {
				$error = "Too much traffic, please try again.";
			} else if (err instanceof Error && err.message.includes("429")) {
				$error = ERROR_MESSAGES.rateLimited;
			} else if (err instanceof Error) {
				$error = err.message;
			} else {
				$error = ERROR_MESSAGES.default;
			}
			console.error(err);
		} finally {
			let sidebarRefresh: Promise<void> | undefined;
			try {
				writeMessageInFlight = false;
				activeGenerationId = undefined;
				if (!turnSettlement.hasWaiter(startConvId)) {
					$loading = false;
				}
				pending = false;
				resuming = false;
				// Wait for the stop request to complete before refreshing data,
				// so the abort marker is durably written before we poll for the
				// terminal state below.
				if (stopRequestPromise) {
					const pendingStopReq = stopRequestPromise;
					await pendingStopReq.catch(() => {});
					if (stopRequestPromise === pendingStopReq) {
						stopRequestPromise = undefined;
					}
				}
				const stoppedHere = stopRequestedFor === startConvId;
				// Only re-run the loads that actually need fresh data: the
				// conversation page (new messages) and the sidebar list
				// (updated title / updatedAt via client-owned store refresh).
				// Avoids the 5 redundant bootstrap requests (models, settings, user,
				// public-config, feature-flags) that a full invalidateAll() would trigger.
				// When this finally runs because beforeNavigate aborted the stream
				// ($isAborted set without a stop click), invalidating would cancel
				// that very navigation (e.g. the "New Chat" click that triggered
				// the abort) before the router even exposes it via `navigating`.
				// Skip the refresh: the destination page loads its own data.
				const abortedByNavigation = $isAborted && !stoppedHere;
				if (!abortedByNavigation) {
					// stop-generating returns as soon as the abort marker is written,
					// NOT when the generating pod has persisted interrupted:true.
					// Invalidating right away would load a non-terminal snapshot that
					// wipes the optimistic interrupted flag and shows a stuck
					// streaming state. Wait (bounded) for the persisted state to
					// become terminal before refreshing.
					if (stoppedHere) {
						await waitForTerminalPersist(startConvId);
					}
					if (droppedMidTurn()) {
						// Not awaited: it retries for as long as the network is down.
						void resyncTurn();
					} else {
						sidebarRefresh = convsStore.refresh();
						await safeInvalidate(UrlDependency.Conversation);
						await tick();
					}
				}
			} finally {
				turn.finish();
			}
			await sidebarRefresh;
		}
	}

	// Stream a turn this tab did not start (a returning tab, a second device, a run still
	// in flight at load) into its message via the shared consumer. Resumes at the message's
	// materialized cursor so no content is replayed twice. The subscription is keyed by the
	// TURN, not the producer: a parked wait keeps the same connection, and the sweeper's
	// resumed run continues the same sequence — there is no new identity to discover.
	//
	// Only call this on a freshly loaded snapshot. `materializedSeq` matches the content
	// the snapshot came with; once live events have been applied the message is ahead of
	// it, and resuming from it replays text. Anything reconnecting mid-turn goes through
	// resubscribeReattach (same subscription, its own cursor) or resyncTurn (new snapshot).
	async function reattachToRun() {
		if (!browser || writeMessageInFlight || reattachController) return;
		const lastAssistant = messages.findLast((m) => m.from === "assistant");
		if (!lastAssistant || !lastAssistant.generationId || !isTurnSubscribable(lastAssistant)) {
			return;
		}

		const controller = new AbortController();
		reattachController = controller;
		const runConvId = convId;
		const streamingMode = resolveStreamingMode($settings);

		const url = new URL(
			`${base}/conversation/${encodeURIComponent(runConvId)}/stream`,
			window.location.href
		);
		url.searchParams.set("messageId", lastAssistant.id);
		url.searchParams.set("fromSeq", String(lastAssistant.materializedSeq ?? 0));

		const stream = reattachStream(url.toString(), controller.signal);
		resubscribeReattach = stream.resubscribe;
		let closed: ReattachClosedError | undefined;

		try {
			await consumeReattachStream(stream.updates, lastAssistant, {
				streamingMode,
				maxUpdateTime: updateDebouncer.maxUpdateTime,
				isAborted: () => controller.signal.aborted,
				onAbort: () => controller.abort(),
				onStreamStart: () => {
					$outOfCredits = null;
				},
				onTitle: (title) => convsStore.update(runConvId, { title }),
				onPlan: (update) => {
					if (ML_ASSISTANT_MODE)
						mlAssistant.setPlan(planStepsToMlSteps(update.steps), update.version);
				},
				onBudget: (update) => {
					if (ML_ASSISTANT_MODE) {
						mlAssistant.setBudget({
							totalMicroUsd: update.totalMicroUsd,
							spentMicroUsd: update.spentMicroUsd,
							reservedMicroUsd: update.reservedMicroUsd,
						});
					}
				},
				onTurnState: (update) => {
					noteServerNow(update.serverNow);
				},
				onError: (update) => {
					if (!showPaymentError(update)) $error = update.message ?? "An error has occurred";
				},
			});
		} catch (err) {
			if (err instanceof ReattachClosedError) closed = err;
			else console.error(err);
		} finally {
			const aborted = controller.signal.aborted;
			if (reattachController === controller) {
				reattachController = undefined;
				resubscribeReattach = undefined;
			}
			// Reconcile with the canonical message once the run ends. Skip on abort
			// (navigation/stop refresh themselves) or if we have moved conversations.
			if (!aborted && convId === runConvId) {
				if (closed) {
					// Paced: an endpoint that keeps refusing would otherwise spin
					// reload → subscribe → refused as fast as the network allows.
					reattachFailures = closed.opened ? 1 : reattachFailures + 1;
					void resyncTurn(reconnectBackoffMs(reattachFailures));
				} else {
					reattachFailures = 0;
					await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
				}
			}
		}
	}

	// Recovery for a turn that lost its stream: wait until the conversation is reachable,
	// then reload it and let the sync effect re-subscribe or show the turn ended. The
	// probe comes first because a load that fails redirects home, which must not happen
	// on a network blip.
	async function resyncTurn(initialDelayMs = 0) {
		if (!browser) return;
		if (resyncController) {
			retryResyncNow?.();
			return;
		}

		const controller = new AbortController();
		resyncController = controller;
		const runConvId = convId;
		// Released the moment it is aborted, not when the loop unwinds: a recovery requested
		// in between would find a resync "running", do nothing, and never start.
		const release = () => {
			if (resyncController !== controller) return;
			resyncController = undefined;
			retryResyncNow = undefined;
		};
		controller.signal.addEventListener("abort", release, { once: true });

		const wait = waitUntilReachable({
			signal: controller.signal,
			initialDelayMs,
			probe: async (signal) => {
				const response = await fetch(
					`${base}/api/v2/conversations/${encodeURIComponent(runConvId)}`,
					{ signal }
				);
				// Only the status matters, and the body can be the whole conversation.
				void response.body?.cancel();
				return response.status < 500;
			},
		});
		retryResyncNow = wait.retryNow;
		const reachable = await wait.done;

		// Also released before the reload, not after: the reload re-subscribes, and if that
		// subscription is refused while this is still marked in flight, its own recovery
		// would find a resync "running", do nothing, and the retries would stop.
		release();
		controller.signal.removeEventListener("abort", release);
		if (!reachable || convId !== runConvId || writeMessageInFlight || reattachController) return;
		await Promise.all([safeInvalidate(UrlDependency.Conversation), convsStore.refresh()]);
	}

	function reconnectTurn() {
		const action = reconnectAction({
			lastAssistant: messages.findLast((m) => m.from === "assistant"),
			writeInFlight: writeMessageInFlight,
			subscribed: reattachController !== undefined,
			resyncing: resyncController !== undefined,
		});
		if (action === "resubscribe") resubscribeReattach?.();
		else if (action === "resync") void resyncTurn();
	}

	function scheduleReconnect() {
		clearTimeout(reconnectTimer);
		reconnectTimer = setTimeout(reconnectTurn, RECONNECT_DEBOUNCE_MS);
	}

	function handleVisibilityChange() {
		if (document.visibilityState === "visible") scheduleReconnect();
	}

	function handlePageShow(event: PageTransitionEvent) {
		if (event.persisted) scheduleReconnect();
	}

	// Poll the conversation API until the last assistant message is terminal
	// (interrupted, final answer, or error persisted), bounded at ~3.2s. Used
	// after a Stop so the post-stop refresh reads settled data instead of a
	// mid-abort snapshot.
	async function waitForTerminalPersist(id: string) {
		const client = useAPIClient();
		for (let attempt = 0; attempt < 8; attempt++) {
			try {
				const conversation = (await client.conversations({ id }).get().then(handleResponse)) as {
					messages: Message[];
				};
				if (!isConversationGenerationActive(conversation.messages)) return;
			} catch {
				return; // cannot verify; fall through to the single refresh
			}
			await new Promise((resolve) => setTimeout(resolve, 400));
		}
	}

	async function stopGeneration() {
		if (data.slackThreadUrl || data.automationRepoUrl) return;
		// Snapshot the stop point first: the generation run this tab started
		// (if any) and how many characters of the reply are on screen right
		// now. The server clamps the persisted text back to this so the
		// interrupted message cannot "grow back" past what the user saw while
		// the abort marker was in flight.
		const lastAssistant = messages.findLast((m) => m.from === "assistant");
		const stopPoint =
			activeGenerationId !== undefined && lastAssistant
				? { generationId: activeGenerationId, seenContentLength: lastAssistant.content.length }
				: undefined;

		turnSettlement.cancelWaiters(convId);
		stopRequestedFor = convId;
		queuedInputs.takeBack();
		$isAborted = true;
		$loading = false;
		messageUpdatesAbortController.abort();
		reattachController?.abort();
		reattachController = undefined;
		resyncController?.abort();

		// Mark the last assistant message as interrupted locally so
		// isConversationGenerationActive() immediately returns false,
		// preventing $loading from re-enabling.
		if (lastAssistant) {
			lastAssistant.interrupted = true;
		}

		const sendStopRequest = async () => {
			const response = await fetch(
				`${base}/conversation/${encodeURIComponent(convId)}/stop-generating`,
				{
					method: "POST",
					...(stopPoint && {
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(stopPoint),
					}),
				}
			);
			if (!response.ok) {
				throw new Error(`Stop request failed: ${response.status}`);
			}
			const body = (await response.json().catch(() => ({}))) as {
				cancelledQueuedInputs?: string[];
			};
			queuedInputs.stopped(body.cancelledQueuedInputs ?? []);
		};

		// Store the promise so writeMessage's finally block can await it
		// before refreshing data. Losing this request entirely means the server
		// never learns about the stop (the abort marker is what cross-pod
		// generation watchers act on), so retry with backoff instead of giving
		// up after a single transient failure.
		const promise = (async () => {
			await queuedInputs.settled();
			const delays = [0, 300, 1000, 3000];
			for (const [attempt, delay] of delays.entries()) {
				if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
				try {
					await sendStopRequest();
					return;
				} catch (err) {
					if (attempt === delays.length - 1) {
						console.error("Failed to stop generation", err);
						$error = "Failed to stop generation. Please try again.";
					}
				}
			}
		})();
		stopRequestPromise = promise;

		try {
			await promise;
		} finally {
			if (stopRequestPromise === promise) {
				stopRequestPromise = undefined;
			}
		}
	}

	function handleKeydown(event: KeyboardEvent) {
		// Stop generation on ESC key when loading
		if (event.key === "Escape" && $loading) {
			event.preventDefault();
			stopGeneration();
		}
	}

	onMount(async () => {
		// Read the first message from SvelteKit shallow-routing history state.
		// Text is serialized directly; File objects travel via the pendingFiles
		// client-side Map, retrieved once by nonce and then discarded.
		// On a hard refresh page.state is empty, so both values are undefined
		// and we skip straight to the background-generation check below.
		const pendingText = page.state.pendingMessage as string | undefined;
		if (pendingText) {
			const nonce = page.state.pendingFilesNonce as string | undefined;
			files = nonce ? consumePendingFiles(nonce) : [];
			// Clear the history entry before submitting: returning to it via
			// Back/Forward re-runs onMount, and a lingering pendingMessage
			// would resubmit the prompt (without files, whose nonce is spent).
			replaceState("", {});
			await writeMessage({ prompt: pendingText });
		}

		// Resume a generation still in flight for this conversation on load.
		reattachToRun();
	});

	async function onMessage(content: string) {
		if (data.slackThreadUrl || data.automationRepoUrl) return;
		await writeMessage({ prompt: content });
	}

	async function onRetry(payload: { id: Message["id"]; content?: string }) {
		if (data.slackThreadUrl || data.automationRepoUrl) return;
		if (requireAuthUser()) return;

		const lastMsgId = payload.id;
		messagesPath = createMessagesPath(messages, lastMsgId);

		await writeMessage({
			prompt: payload.content,
			messageId: payload.id,
			isRetry: true,
		});
	}

	async function onShowAlternateMsg(payload: { id: Message["id"] }) {
		const msgId = payload.id;
		messagesPath = createMessagesPath(messages, msgId);
	}

	const settings = useSettingsStore();
	let messages = $state(untrack(() => data.messages));
	// Local copy of rootMessageId avoids mutating the load-data prop directly.
	// It is set when the first message of a new conversation is created, and
	// re-synced from server data whenever the conversation changes.
	let rootMessageId = $state(untrack(() => data.rootMessageId));

	// Resync local message state from server data ONLY when the conversation
	// changes (sidebar navigation) or the load data itself was refreshed
	// (post-stream invalidation). Two hard constraints, both learned from
	// prod incidents:
	//
	// 1. `pending` must NOT be a reactive dependency of this effect. It flips
	//    false when the first streaming token arrives; reading it tracked made
	//    that flip re-run the effect and overwrite the locally appended
	//    user/assistant messages with the stale page-load snapshot, blanking
	//    the conversation until the stream finished (prod incident 2026-06-11).
	//    It is therefore only ever read inside untrack().
	// 2. A sync may only happen when `data.messages` identity actually changed
	//    (or the conversation changed): re-running this effect for any other
	//    reason must be a no-op.
	//
	// A mid-stream load refresh (pending still true) is intentionally skipped;
	// the finally block in writeMessage invalidates again after the stream
	// ends, so the post-completion sync still lands.
	let _lastSyncedConvId = untrack(() => convId); // plain variable — no reactive overhead needed
	let _lastSyncedMessages = untrack(() => data.messages); // plain variable — identity tracking only
	$effect(() => {
		const currentConvId = convId; // reactive dep
		const newMessages = data.messages; // reactive dep

		const convChanged = currentConvId !== _lastSyncedConvId;
		const dataChanged = newMessages !== _lastSyncedMessages;

		if (convChanged || (dataChanged && untrack(() => !pending))) {
			if (convChanged) {
				reattachFailures = 0;
				resyncController?.abort();
			}
			messages = newMessages;
			rootMessageId = data.rootMessageId;
			_lastSyncedConvId = currentConvId;
			_lastSyncedMessages = newMessages;
			// Drop the reattach for the previous conversation/snapshot and resume if the
			// current one is in flight. In untrack() so it adds no reactive dependencies.
			untrack(() => {
				reattachController?.abort();
				reattachController = undefined;
				reattachToRun();
			});
		}
	});

	$effect(() => {
		// No staleness heuristic: the reaper marks a dead run terminal, flipping this false.
		const streaming = isConversationGenerationActive(messages);
		if (waitingToSend) {
			$loading = true;
		} else if (stopRequestedFor === convId) {
			$loading = false;
		} else if (streaming) {
			$loading = true;
		} else if (!pending) {
			$loading = false;
		}
	});

	// No discovery here, by design: the reattach subscription is keyed by the
	// TURN and stays open across parks and questions, so resumes and answers
	// arrive on the held connection. The turn state travels in-band; the only
	// thing this tab notes from it is the clock-skew reference.
	$effect(() => {
		noteServerNow(data.turnState?.serverNow);
	});

	// create a linear list of `messagesPath` from `messages` that is a tree of threaded messages
	let messagesPath = $derived(createMessagesPath(messages));
	let messagesAlternatives = $derived(createMessagesAlternatives(messages));

	$effect(() => {
		if (browser && messagesPath.at(-1)?.id) {
			localStorage.setItem("leafId", messagesPath.at(-1)?.id as string);
		}
	});

	beforeNavigate(() => {
		if (!page.params.id) return;

		// Stop consuming here; the generation keeps running server-side and this or
		// another tab reattaches to it on the next visit.
		turnSettlement.cancelWaiters(convId);
		$isAborted = true;
		$loading = false;
		messageUpdatesAbortController.abort();
		reattachController?.abort();
		reattachController = undefined;
		resyncController?.abort();
		clearTimeout(reconnectTimer);
	});

	onDestroy(() => {
		clearTimeout(reconnectTimer);
		resyncController?.abort();
	});

	let title = $derived.by(() => {
		const rawTitle =
			convsStore.list.find((conv) => conv.id === page.params.id)?.title ?? data.title;
		return rawTitle ? rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1) : rawTitle;
	});

	// Social preview tags for shared conversation snapshots (7-char share ids),
	// for crawlers that scrape /conversation/{shareId} instead of /r/{shareId}
	let sharePreviewId = $derived(
		page.params.id && page.params.id.length === 7 ? page.params.id : undefined
	);
</script>

<svelte:window onkeydown={handleKeydown} ononline={scheduleReconnect} onpageshow={handlePageShow} />
<svelte:document onvisibilitychange={handleVisibilityChange} />

<svelte:head>
	<title>{title}</title>
</svelte:head>

{#if sharePreviewId}
	<SharePreviewTags shareId={sharePreviewId} {title} {messages} {rootMessageId} />
{/if}

<ChatWindow
	loading={$loading}
	{pending}
	{resuming}
	messages={messagesPath as Message[]}
	{messagesAlternatives}
	shared={data.shared}
	slackThreadUrl={data.slackThreadUrl}
	automationRepoUrl={data.automationRepoUrl}
	preprompt={data.preprompt}
	bind:draft
	bind:files
	bind:dashboardViews
	bind:paperQuotes
	onmessage={onMessage}
	onretry={onRetry}
	onshowAlternateMsg={onShowAlternateMsg}
	onstop={stopGeneration}
	onqueuedturn={() => resyncTurn()}
	models={data.models}
	currentModel={findCurrentModel(data.models, data.oldModels, data.model)}
/>

{#if showOutOfCreditsModal}
	<OutOfCreditsModal model={outOfCreditsModel} close={() => (showOutOfCreditsModal = false)} />
{/if}
