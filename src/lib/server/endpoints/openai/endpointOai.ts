import { z } from "zod";
import { openAICompletionToTextGenerationStream } from "./openAICompletionToTextGenerationStream";
import {
	openAIChatToTextGenerationSingle,
	openAIChatToTextGenerationStream,
} from "./openAIChatToTextGenerationStream";
import type { CompletionCreateParamsStreaming } from "openai/resources/completions";
import type {
	ChatCompletionCreateParamsNonStreaming,
	ChatCompletionCreateParamsStreaming,
} from "openai/resources/chat/completions";
import { buildPrompt } from "$lib/buildPrompt";
import { config } from "$lib/server/config";
import type { Endpoint } from "../endpoints";
import type OpenAI from "openai";
import { createImageProcessorOptionsValidator, makeImageProcessor } from "../images";
import { prepareMessagesWithFiles } from "$lib/server/textGeneration/utils/prepareFiles";
import { isStoredPrepromptCopyOfResolved } from "../dropDuplicatePreprompt";
import { historyWindowEnabled } from "$lib/server/textGeneration/utils/historyWindowFlag";
import { windowLimitChars } from "$lib/server/textGeneration/utils/historyWindow";
import { prepareAttachments } from "$lib/server/textGeneration/utils/attachmentBudget";
import { fetchWithProviderFallback } from "./providerFallback";
import { servingProvider } from "./servingProvider";
import { inferenceBillingHeaders } from "$lib/server/billing";
// uuid import removed (no tool call ids)

const DEFAULT_PIN_HEADER = "X-ChatUI-Default-Provider";

export const endpointOAIParametersSchema = z.object({
	weight: z.number().int().positive().default(1),
	model: z.any(),
	type: z.literal("openai"),
	baseURL: z.string().url().default("https://api.openai.com/v1"),
	// Canonical auth token is OPENAI_API_KEY; keep HF_TOKEN as legacy alias
	apiKey: z.string().default(config.OPENAI_API_KEY || config.HF_TOKEN || "sk-"),
	completion: z
		.union([z.literal("completions"), z.literal("chat_completions")])
		.default("chat_completions"),
	defaultHeaders: z.record(z.string()).optional(),
	defaultQuery: z.record(z.string()).optional(),
	extraBody: z.record(z.any()).optional(),
	multimodal: z
		.object({
			image: createImageProcessorOptionsValidator({
				supportedMimeTypes: [
					// Restrict to the most widely-supported formats
					"image/png",
					"image/jpeg",
				],
				preferredMimeType: "image/jpeg",
				maxSizeInMB: 1,
				maxWidth: 1024,
				maxHeight: 1024,
			}),
		})
		.default({}),
	/* enable use of max_completion_tokens in place of max_tokens */
	useCompletionTokens: z.boolean().default(false),
	streamingSupported: z.boolean().default(true),
});

export async function endpointOai(
	input: z.input<typeof endpointOAIParametersSchema>
): Promise<Endpoint> {
	const {
		baseURL,
		apiKey,
		completion,
		model,
		defaultHeaders,
		defaultQuery,
		multimodal,
		extraBody,
		useCompletionTokens,
		streamingSupported,
	} = endpointOAIParametersSchema.parse(input);

	let OpenAI;
	try {
		OpenAI = (await import("openai")).OpenAI;
	} catch (e) {
		throw new Error("Failed to import OpenAI", { cause: e });
	}

	// Store router metadata if captured
	let routerMetadata: { route?: string; model?: string; provider?: string } = {};

	// Custom fetch wrapper to capture response headers for router metadata
	const customFetch = async (url: RequestInfo, init?: RequestInit): Promise<Response> => {
		// the client is shared across calls, so whether this one's provider is a default rides on a
		// header of our own, taken off before the request leaves
		const headers = new Headers(init?.headers);
		const defaultPin = headers.get(DEFAULT_PIN_HEADER) === "1";
		headers.delete(DEFAULT_PIN_HEADER);
		const response = await fetchWithProviderFallback(url, { ...init, headers }, model, {
			defaultPin,
		});

		// Capture router headers if present (fallback for non-streaming)
		const routeHeader = response.headers.get("X-Router-Route");
		const modelHeader = response.headers.get("X-Router-Model");
		const providerHeader = response.headers.get("x-inference-provider");

		if (routeHeader && modelHeader) {
			routerMetadata = {
				route: routeHeader,
				model: modelHeader,
				provider: providerHeader || undefined,
			};
		} else if (providerHeader) {
			// Even without router metadata, capture provider info
			routerMetadata = {
				provider: providerHeader,
			};
		}

		return response;
	};
	const servedRouterMetadata = (servedBy?: string) => ({
		...routerMetadata,
		provider: servingProvider(model, routerMetadata.provider, servedBy),
	});

	const openai = new OpenAI({
		apiKey: apiKey || "sk-",
		baseURL,
		defaultHeaders: {
			...(config.PUBLIC_APP_NAME === "HuggingChat" && { "User-Agent": "huggingchat" }),
			...defaultHeaders,
		},
		defaultQuery,
		fetch: customFetch,
	});

	const imageProcessor = makeImageProcessor(multimodal.image);

	if (completion === "completions") {
		return async ({
			messages,
			preprompt,
			generateSettings,
			conversationId,
			locals,
			abortSignal,
			provider,
			providerIsDefault,
			attachments,
			onAttachments,
		}) => {
			const parameters = { ...model.parameters, ...generateSettings };
			// the prompt renders message content only, pasted text and files have to be in it
			const { contentOf, report } = await prepareAttachments(messages, imageProcessor, false, {
				limitChars: model.contextLength
					? windowLimitChars(model.contextLength, parameters?.max_tokens)
					: undefined,
				mode: attachments,
			});
			onAttachments?.(report);
			const prompt = await buildPrompt({
				messages: messages.map((message, index) => {
					const content = message.from === "user" ? contentOf(index) : message.content;
					return typeof content === "string" ? { ...message, content } : message;
				}),
				preprompt,
				model,
			});

			// Build model ID with optional provider suffix (e.g., "model:fastest" or "model:together")
			const baseModelId = model.id ?? model.name;
			const modelId = provider && provider !== "auto" ? `${baseModelId}:${provider}` : baseModelId;

			const body: CompletionCreateParamsStreaming = {
				model: modelId,
				prompt,
				stream: true,
				max_tokens: parameters?.max_tokens,
				stop: parameters?.stop,
				temperature: parameters?.temperature,
				top_p: parameters?.top_p,
				frequency_penalty: parameters?.frequency_penalty,
				presence_penalty: parameters?.presence_penalty,
			};

			const openAICompletion = await openai.completions.create(body, {
				body: { ...body, ...extraBody },
				headers: {
					...(providerIsDefault ? { [DEFAULT_PIN_HEADER]: "1" } : {}),
					"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
					"X-use-cache": "false",
					...(config.USE_USER_TOKEN === "true" && locals?.token
						? { Authorization: `Bearer ${locals.token}` }
						: {}),
					// Bill to organization if configured
					...inferenceBillingHeaders(locals),
				},
				signal: abortSignal,
			});

			return openAICompletionToTextGenerationStream(openAICompletion);
		};
	} else if (completion === "chat_completions") {
		return async ({
			messages,
			preprompt,
			generateSettings,
			conversationId,
			isMultimodal,
			locals,
			abortSignal,
			provider,
			providerIsDefault,
			reasoningEffort,
			reasoningOverride,
			historyWindow,
			attachments,
			onAttachments,
		}) => {
			// Hoisted above the message prep so the history budget can reserve the
			// reply allowance this request will actually ask for.
			const parameters = { ...model.parameters, ...generateSettings };

			// Format messages for the chat API, handling multimodal content if supported.
			// attachReasoning re-attaches persisted reasoning as reasoning_content on
			// past assistant turns (preserved-thinking models condition on it). The
			// per-user reasoning override wins in both directions, else the model's
			// policy decides — on by default, off only for a blocklisted family
			// (see reasoningPolicy.ts). A model that emitted no reasoning has none
			// to replay, so defaulting on cannot invent one; tool replay stays off
			// here since this path never declares tools.
			// currentProducerModel is this call's own resolved model: when invoked
			// directly for a pinned conversation it's the only model that has ever
			// produced a turn here, and when invoked as a router candidate (the
			// "omni" alias resolves a candidate before delegating here) it's that
			// resolved candidate — either way it gates reasoning_content to history
			// this same model actually produced.
			let messagesOpenAI: OpenAI.Chat.Completions.ChatCompletionMessageParam[] =
				await prepareMessagesWithFiles(messages, imageProcessor, isMultimodal ?? model.multimodal, {
					attachReasoning: reasoningOverride ?? model.preservesReasoning !== false,
					currentProducerModel: model.id ?? model.name,
					contextLengthTokens: model.contextLength,
					maxOutputTokens: parameters?.max_tokens,
					slidingWindow: historyWindowEnabled(),
					window: conversationId ? { conversationId, stored: historyWindow } : undefined,
					attachments,
					onAttachments,
				});

			// Normalize preprompt and handle empty values
			const normalizedPreprompt = typeof preprompt === "string" ? preprompt.trim() : "";

			// Check if a system message already exists as the first message
			const hasSystemMessage = messagesOpenAI.length > 0 && messagesOpenAI[0]?.role === "system";

			if (hasSystemMessage) {
				// Prepend normalized preprompt to existing system content when non-empty
				if (normalizedPreprompt) {
					const userSystemPrompt =
						(typeof messagesOpenAI[0].content === "string"
							? (messagesOpenAI[0].content as string)
							: "") || "";
					// The root system message repeats the conversation's preprompt, which
					// is kept through windowing so a large prompt counts against it. Now
					// that the history is fitted, replace the copy instead of prepending
					// the preprompt to it, so the prompt is sent once.
					messagesOpenAI[0].content = isStoredPrepromptCopyOfResolved(
						userSystemPrompt,
						normalizedPreprompt
					)
						? normalizedPreprompt
						: normalizedPreprompt + (userSystemPrompt ? "\n\n" + userSystemPrompt : "");
				}
			} else {
				// Insert a system message only if the preprompt is non-empty
				if (normalizedPreprompt) {
					messagesOpenAI = [{ role: "system", content: normalizedPreprompt }, ...messagesOpenAI];
				}
			}

			// Build model ID with optional provider suffix (e.g., "model:fastest" or "model:together")
			const baseModelId = model.id ?? model.name;
			const modelId = provider && provider !== "auto" ? `${baseModelId}:${provider}` : baseModelId;

			const body = {
				model: modelId,
				messages: messagesOpenAI,
				stream: streamingSupported,
				// Support two different ways of specifying token limits depending on the model
				...(useCompletionTokens
					? { max_completion_tokens: parameters?.max_tokens }
					: { max_tokens: parameters?.max_tokens }),
				stop: parameters?.stop,
				temperature: parameters?.temperature,
				top_p: parameters?.top_p,
				frequency_penalty: parameters?.frequency_penalty,
				presence_penalty: parameters?.presence_penalty,
				...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
			};

			// Handle both streaming and non-streaming responses with appropriate processors
			if (streamingSupported) {
				const openChatAICompletion = await openai.chat.completions.create(
					body as ChatCompletionCreateParamsStreaming,
					{
						body: { ...body, ...extraBody },
						headers: {
							...(providerIsDefault ? { [DEFAULT_PIN_HEADER]: "1" } : {}),
							"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
							"X-use-cache": "false",
							...(config.USE_USER_TOKEN === "true" && locals?.token
								? { Authorization: `Bearer ${locals.token}` }
								: {}),
							// Bill to organization if configured
							...inferenceBillingHeaders(locals),
						},
						signal: abortSignal,
					}
				);
				return openAIChatToTextGenerationStream(openChatAICompletion, servedRouterMetadata);
			} else {
				const openChatAICompletion = await openai.chat.completions.create(
					body as ChatCompletionCreateParamsNonStreaming,
					{
						body: { ...body, ...extraBody },
						headers: {
							...(providerIsDefault ? { [DEFAULT_PIN_HEADER]: "1" } : {}),
							"ChatUI-Conversation-ID": conversationId?.toString() ?? "",
							"X-use-cache": "false",
							...(config.USE_USER_TOKEN === "true" && locals?.token
								? { Authorization: `Bearer ${locals.token}` }
								: {}),
							// Bill to organization if configured
							...inferenceBillingHeaders(locals),
						},
						signal: abortSignal,
					}
				);
				return openAIChatToTextGenerationSingle(openChatAICompletion, servedRouterMetadata);
			}
		};
	} else {
		throw new Error("Invalid completion type");
	}
}
