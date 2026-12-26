import type { ReasoningEffort } from "$lib/types/Settings";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];

const REASONING_EFFORT_SET = new Set<string>(REASONING_EFFORTS);

export function isReasoningEffort(value: string): value is ReasoningEffort {
	return REASONING_EFFORT_SET.has(value);
}

/**
 * Filters a requested `reasoning_effort` against the model's advertised effort
 * choices. When `supportedEfforts` is absent or empty, all Chat UI effort levels
 * remain allowed (preserving existing behavior for models configured without an
 * explicit effort list).
 */
export function resolveReasoningEffort(
	effort: ReasoningEffort | undefined,
	supportedEfforts?: readonly ReasoningEffort[]
): ReasoningEffort | undefined {
	if (!effort) return undefined;
	if (supportedEfforts && supportedEfforts.length > 0 && !supportedEfforts.includes(effort)) {
		return undefined;
	}
	return effort;
}
