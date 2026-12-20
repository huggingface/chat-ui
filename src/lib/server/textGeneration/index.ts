import { preprocessMessages } from "../endpoints/preprocessMessages";
import { dropDuplicatePreprompt } from "../endpoints/dropDuplicatePreprompt";

import { generateTitleForConversation } from "./title";
import {
	type MessageUpdate,
	MessageUpdateType,
	MessageUpdateStatus,
} from "$lib/types/MessageUpdate";
import { generate } from "./generate";
import { runMcpFlow } from "./mcp/runMcpFlow";
import { mergeAsyncGenerators } from "$lib/utils/mergeAsyncGenerators";
import type { TextGenerationContext } from "./types";
import {
	isMlAssistantConversation,
	mlAssistantBillingTarget,
	pinnedHubToken,
} from "$lib/server/mlAssistant";
import { settleMlBudget } from "$lib/server/mlBudget/settle";
import { reservedMicroUsd } from "$lib/utils/mlBudget";
import { logger } from "$lib/server/logger";
import { resolvePreprompt, resolveTurnContext } from "./preprompt";
import { mlVirtualFilesEnabled } from "$lib/server/mlFiles/enabled";
import { mlStateBlockEnabled } from "$lib/server/mlRegistry/stateBlock";
import { AttachmentOverflowError } from "./utils/attachmentBudget";
import { attachmentBudgetEnabled } from "./utils/attachmentBudgetFlag";
import type { EndpointMessage } from "../endpoints/endpoints";

/** Updates that mean the user has already been shown something for this turn. */
function isVisibleWork(update: MessageUpdate): boolean {
	return (
		update.type === MessageUpdateType.Stream ||
		update.type === MessageUpdateType.Tool ||
		update.type === MessageUpdateType.Reasoning ||
		update.type === MessageUpdateType.FinalAnswer
	);
}

/** appends the turn context to the latest user message, where the tool flow puts it */
function withTurnContext(messages: EndpointMessage[], text: string): EndpointMessage[] {
	const index = messages.findLastIndex((m) => m.from === "user");
	if (index === -1) return messages;
	return messages.map((m, i) => (i === index ? { ...m, content: `${m.content}\n\n${text}` } : m));
}

async function* keepAlive(done: AbortSignal): AsyncGenerator<MessageUpdate, undefined, undefined> {
	while (!done.aborted) {
		yield {
			type: MessageUpdateType.Status,
			status: MessageUpdateStatus.KeepAlive,
		};
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

export async function* textGeneration(ctx: TextGenerationContext) {
	const done = new AbortController();

	const titleGen = generateTitleForConversation(ctx.conv, ctx.locals);
	const textGen = textGenerationWithoutTitle(ctx, done);
	const keepAliveGen = keepAlive(done.signal);

	// keep alive until textGen is done

	yield* mergeAsyncGenerators([titleGen, textGen, keepAliveGen]);
}

async function* textGenerationWithoutTitle(
	ctx: TextGenerationContext,
	done: AbortController
): AsyncGenerator<MessageUpdate, undefined, undefined> {
	yield {
		type: MessageUpdateType.Status,
		status: MessageUpdateStatus.Started,
	};

	const { conv, messages } = ctx;
	const convId = conv._id;

	// ML Assistant conversations run the preset instead of the user's per-model
	// custom prompt, and get its capabilities regardless of what the model
	// advertises: the preset is a mode, not a set of defaults to fall back from.
	// Outside it nothing changes — artifacts stay opt-in per model.
	const mlAssistant = isMlAssistantConversation(conv);

	// Settle finished jobs before the remaining budget is read anywhere this
	// turn — the session-context line and the gate must both see refunds land.
	if (mlAssistant && conv.mlBudget) {
		try {
			// Same effective credential as dispatch: an operator-pinned Hub entry
			// launched the jobs, so it is what can read them back; the user's own
			// token otherwise.
			const token =
				pinnedHubToken() ??
				(ctx.locals as unknown as { hfAccessToken?: string } | undefined)?.hfAccessToken ??
				(ctx.locals as unknown as { token?: string } | undefined)?.token;
			const settled = await settleMlBudget({
				conversationId: convId,
				budget: conv.mlBudget,
				...(token ? { token } : {}),
			});
			// A changed ledger must reach the strip now: the guard only emits on
			// gated calls, so a turn of text or log reads would otherwise leave the
			// old hold on screen after the refund landed.
			if (settled !== conv.mlBudget) {
				conv.mlBudget = settled;
				yield {
					type: MessageUpdateType.Budget,
					totalMicroUsd: settled.totalMicroUsd,
					spentMicroUsd: settled.spentMicroUsd,
					reservedMicroUsd: reservedMicroUsd(settled),
				};
			}
		} catch (err) {
			// A failed settle only leaves holds in place — safe to run the turn on.
			logger.warn({ err: String(err) }, "[mlBudget] settle pass failed; continuing");
		}
	}

	const promptBillingTarget = mlAssistant ? mlAssistantBillingTarget(ctx.locals) : undefined;
	const preprompt = resolvePreprompt({
		conversationPreprompt: conv.preprompt,
		mlAssistant,
		virtualFiles: mlVirtualFilesEnabled(conv),
		stateBlock: mlStateBlockEnabled(conv),
		attachmentBudget: attachmentBudgetEnabled(),
		headless: conv.headless,
		artifactsOverride: ctx.artifactsOverride,
		supportsArtifacts: ctx.model.supportsArtifacts,
		username: ctx.username,
		publishNamespace: ctx.locals?.publishNamespace,
		timezone: (ctx.locals as unknown as { timezone?: string } | undefined)?.timezone,
		// The same target the dispatch rewrite uses. BillTo remains the valid Hub
		// namespace; the resource group is a separate attribution field.
		billTo: promptBillingTarget?.namespace,
		billingResourceGroup: promptBillingTarget?.resourceGroupId,
	});

	const turnContext = resolveTurnContext({
		mlAssistant,
		timezone: (ctx.locals as unknown as { timezone?: string } | undefined)?.timezone,
		budget: conv.mlBudget,
	});

	// The root system message repeats conv.preprompt; both paths below prepend the
	// preprompt again, so drop that copy to send the system prompt only once.
	const processedMessages = dropDuplicatePreprompt(
		await preprocessMessages(messages, convId),
		conv.preprompt
	);
	// the tool-free fallback has no state block to ride with, so it gets the stamp here
	const fallbackMessages = turnContext
		? withTurnContext(processedMessages, turnContext)
		: processedMessages;

	let mcpProducedOutput = false;

	// Try MCP tool flow first; fall back to default generation if not selected/available
	try {
		const mcpGen = runMcpFlow({
			model: ctx.model,
			conv,
			messages: processedMessages,
			assistant: ctx.assistant,
			forceMultimodal: ctx.forceMultimodal,
			forceTools: mlAssistant || ctx.forceTools,
			provider: ctx.provider,
			providerIsDefault: ctx.providerIsDefault,
			reasoningEffort: ctx.reasoningEffort,
			reasoningOverride: ctx.reasoningOverride,
			locals: ctx.locals,
			preprompt,
			turnContext,
			abortSignal: ctx.abortController.signal,
			abortController: ctx.abortController,
			promptedAt: ctx.promptedAt,
			generationId: ctx.generationId,
			messageId: ctx.messageId,
		});

		let step = await mcpGen.next();
		while (!step.done) {
			if (isVisibleWork(step.value)) mcpProducedOutput = true;
			yield step.value;
			step = await mcpGen.next();
		}
		const mcpResult = step.value;
		// `!mcpProducedOutput` is not redundant with the result: runMcpFlow catches its own
		// errors, so a failure could still surface here as "not_applicable" rather than a
		// throw, and re-running would discard whatever the user has already been shown.
		if (mcpResult === "not_applicable" && !mcpProducedOutput) {
			// fallback to normal text generation
			yield* generate({ ...ctx, messages: fallbackMessages }, preprompt);
		}
		// Every other result already emitted a final answer; falling back would replace it.
	} catch (err) {
		// Don't fall back on abort errors - user intentionally stopped
		const isAbort =
			ctx.abortController.signal.aborted ||
			(err instanceof Error &&
				(err.name === "AbortError" ||
					err.name === "APIUserAbortError" ||
					err.message.includes("Request was aborted")));
		if (isAbort) {
			// nothing to recover; the partial message is already what the user saw
		} else if (mcpProducedOutput || err instanceof AttachmentOverflowError) {
			// falling back would discard the tool work, or resend the attachments just refused
			throw err;
		} else {
			// Nothing was shown yet, so a clean tool-free retry is a real recovery.
			yield* generate({ ...ctx, messages: fallbackMessages }, preprompt);
		}
	}
	done.abort();
}
