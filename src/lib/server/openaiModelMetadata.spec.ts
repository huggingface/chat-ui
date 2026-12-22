import { describe, expect, it } from "vitest";
import { extractOpenAIModelMetadata } from "./openaiModelMetadata";
import { resolveReasoningEffort } from "$lib/utils/reasoningEffort";

describe("extractOpenAIModelMetadata", () => {
	it("preserves HF Router per-provider aggregation and id display name", () => {
		const meta = extractOpenAIModelMetadata(
			{
				id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
				name: "Should Be Ignored On HF Router",
				context_length: 999999,
				providers: [
					{ supports_tools: true, context_length: 131072 },
					{ supports_tools: false, context_length: 65536 },
				],
				architecture: { input_modalities: ["text", "image"] },
			},
			{ isHFRouter: true }
		);

		expect(meta).toEqual({
			displayName: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
			contextLength: 65536,
			supportsImageInput: true,
			supportsTools: true,
			supportsReasoning: false,
			reasoningEfforts: undefined,
		});
	});

	it("discovers name, context_length, capabilities, and supported reasoning_efforts from OpenAI-compatible endpoints", () => {
		const multimodalModel = extractOpenAIModelMetadata(
			{
				id: "deepseek-v4.1-flash-1214",
				name: "DeepSeek V4.1 Flash 1214",
				context_length: 1048576,
				capabilities: ["text", "streaming", "tools", "images"],
				reasoning_efforts: ["none", "low", "high", "max"],
			},
			{ isHFRouter: false }
		);

		expect(multimodalModel).toEqual({
			displayName: "DeepSeek V4.1 Flash 1214",
			contextLength: 1048576,
			supportsImageInput: true,
			supportsTools: true,
			supportsReasoning: true,
			reasoningEfforts: ["low", "high"],
		});

		const textOnlyModel = extractOpenAIModelMetadata(
			{
				id: "glm-5.3-abliterated",
				name: "GLM-5.3 Abliterated",
				context_length: 1048576,
				capabilities: ["text", "streaming", "tools"],
				reasoning_efforts: ["low", "high", "max"],
			},
			{ isHFRouter: false }
		);

		expect(textOnlyModel).toEqual({
			displayName: "GLM-5.3 Abliterated",
			contextLength: 1048576,
			supportsImageInput: false,
			supportsTools: true,
			supportsReasoning: true,
			reasoningEfforts: ["low", "high"],
		});
	});

	it("handles minimal OpenAI /v1/models entries and non-standard field shapes safely", () => {
		expect(extractOpenAIModelMetadata({ id: "gpt-4o" }, { isHFRouter: false })).toEqual({
			displayName: "gpt-4o",
			contextLength: undefined,
			supportsImageInput: false,
			supportsTools: false,
			supportsReasoning: false,
			reasoningEfforts: undefined,
		});

		expect(
			extractOpenAIModelMetadata(
				{
					id: "custom-model",
					name: "   ",
					context_length: 0,
					capabilities: { vision: true },
					reasoning_efforts: ["none", "max"],
				},
				{ isHFRouter: false }
			)
		).toEqual({
			displayName: "custom-model",
			contextLength: undefined,
			supportsImageInput: false,
			supportsTools: false,
			supportsReasoning: false,
			reasoningEfforts: undefined,
		});
	});
});

describe("resolveReasoningEffort", () => {
	it("constrains requested effort to advertised values and omits unsupported selections", () => {
		expect(resolveReasoningEffort("low", ["low", "high"])).toBe("low");
		expect(resolveReasoningEffort("high", ["low", "high"])).toBe("high");
		expect(resolveReasoningEffort("medium", ["low", "high"])).toBeUndefined();
		expect(resolveReasoningEffort(undefined, ["low", "high"])).toBeUndefined();
	});

	it("allows all standard efforts when supportedEfforts is omitted", () => {
		expect(resolveReasoningEffort("low", undefined)).toBe("low");
		expect(resolveReasoningEffort("medium", undefined)).toBe("medium");
		expect(resolveReasoningEffort("high", undefined)).toBe("high");
	});
});
