import type { ReasoningEffort } from "$lib/types/Settings";
import { REASONING_EFFORTS, isReasoningEffort } from "$lib/utils/reasoningEffort";

export interface OpenAIModelEntry {
	id: string;
	name?: unknown;
	description?: string;
	context_length?: unknown;
	capabilities?: unknown;
	reasoning_efforts?: unknown;
	providers?: Array<{
		supports_tools?: boolean;
		context_length?: number;
		[key: string]: unknown;
	}>;
	architecture?: {
		input_modalities?: string[];
		[key: string]: unknown;
	};
	[key: string]: unknown;
}

export interface DiscoveredModelMetadata {
	displayName: string;
	contextLength: number | undefined;
	supportsImageInput: boolean;
	supportsTools: boolean;
	supportsReasoning: boolean;
	reasoningEfforts: ReasoningEffort[] | undefined;
}

const IMAGE_CAPABILITIES = new Set(["image", "images", "vision"]);
const TOOL_CAPABILITIES = new Set(["tools", "tool_calling", "function_calling"]);

function asLowercaseStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim().toLowerCase())
		.filter(Boolean);
}

function asPositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Extracts model capabilities and display metadata from an OpenAI-compatible
 * `/v1/models` entry.
 *
 * Preserves Hugging Face Inference Providers router behavior (per-provider
 * `supports_tools` and minimum `context_length`, plus `architecture.input_modalities`),
 * while also honoring top-level fields (`name`, `context_length`, `capabilities`,
 * `reasoning_efforts`) returned by OpenAI-compatible gateways such as UncensoredLabs.
 */
export function extractOpenAIModelMetadata(
	model: OpenAIModelEntry,
	options: { isHFRouter: boolean }
): DiscoveredModelMetadata {
	const rawName = typeof model.name === "string" ? model.name.trim() : "";
	const displayName = !options.isHFRouter && rawName ? rawName : model.id;

	const inputModalities = asLowercaseStrings(model.architecture?.input_modalities);
	const capabilities = asLowercaseStrings(model.capabilities);

	const supportsImageInput =
		inputModalities.includes("image") ||
		inputModalities.includes("vision") ||
		capabilities.some((capability) => IMAGE_CAPABILITIES.has(capability));

	// If any provider supports tools, or the model advertises tool capability, enable tools.
	const supportsTools =
		Boolean((model.providers ?? []).some((p) => p?.supports_tools === true)) ||
		capabilities.some((capability) => TOOL_CAPABILITIES.has(capability));

	// Smallest window any provider offers, not the largest: with `provider: "auto"`
	// the router picks, so a request sized for the roomiest provider would overflow
	// whichever one actually serves it. Fall back to top-level `context_length` when
	// no per-provider context window is reported.
	const reportedContexts = (model.providers ?? [])
		.map((p) => p?.context_length)
		.filter((n): n is number => typeof n === "number" && n > 0);
	const contextLength = reportedContexts.length
		? Math.min(...reportedContexts)
		: asPositiveInt(model.context_length);

	const advertisedEfforts = new Set(
		asLowercaseStrings(model.reasoning_efforts).filter(isReasoningEffort)
	);
	const matchedEfforts = REASONING_EFFORTS.filter((effort) => advertisedEfforts.has(effort));
	const reasoningEfforts = matchedEfforts.length > 0 ? matchedEfforts : undefined;
	const supportsReasoning = Boolean(reasoningEfforts);

	return {
		displayName,
		contextLength,
		supportsImageInput,
		supportsTools,
		supportsReasoning,
		reasoningEfforts,
	};
}
