/**
 * Builds the partial settings payload a tab sends when saving.
 *
 * Every save used to post the tab's whole copy of the settings, and the server
 * replaced each stored field with it. A tab opened before a system prompt was
 * saved elsewhere still held the old per-model maps, so any later change in
 * that tab (even one that only touched `activeModel`) erased the newer prompt.
 *
 * Instead, a tab diffs its current settings against the last state it knows
 * was stored (the baseline: what it loaded, plus what it has since saved) and
 * sends only what changed. Per-model maps are sent key by key, and a key the
 * tab removed is sent as `null` so the server deletes just that entry.
 */

export const SETTINGS_MAP_FIELDS = [
	"customPrompts",
	"customPromptsEnabled",
	"multimodalOverrides",
	"toolsOverrides",
	"artifactsOverrides",
	"hidePromptExamples",
	"providerOverrides",
	"reasoningEffortOverrides",
	"reasoningOverrides",
] as const;

export type SettingsMapField = (typeof SETTINGS_MAP_FIELDS)[number];

/** Client-only fields that are never persisted. */
const LOCAL_ONLY_FIELDS = new Set(["recentlySaved"]);

type AnySettings = Record<string, unknown>;
type NestedMap = Record<string, unknown>;

export function isSettingsMapField(key: string): key is SettingsMapField {
	return (SETTINGS_MAP_FIELDS as readonly string[]).includes(key);
}

function asMap(value: unknown): NestedMap {
	return value && typeof value === "object" ? (value as NestedMap) : {};
}

/** Copy of `settings` without client-only fields, safe to keep as a baseline. */
export function snapshotSettings(settings: AnySettings): AnySettings {
	const snapshot: AnySettings = {};
	for (const [key, value] of Object.entries(settings)) {
		if (LOCAL_ONLY_FIELDS.has(key)) continue;
		snapshot[key] = isSettingsMapField(key) ? { ...asMap(value) } : value;
	}
	return snapshot;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
	return false;
}

/**
 * Returns the fields (and, for per-model maps, the nested keys) whose value in
 * `current` differs from `baseline`. Removed nested keys map to `null`.
 */
export function diffSettings(baseline: AnySettings, current: AnySettings): AnySettings {
	const patch: AnySettings = {};
	for (const [key, value] of Object.entries(current)) {
		if (LOCAL_ONLY_FIELDS.has(key)) continue;
		if (isSettingsMapField(key)) {
			const before = asMap(baseline[key]);
			const after = asMap(value);
			const nested: NestedMap = {};
			for (const [nestedKey, nestedValue] of Object.entries(after)) {
				if (!sameValue(before[nestedKey], nestedValue)) nested[nestedKey] = nestedValue;
			}
			for (const nestedKey of Object.keys(before)) {
				if (!(nestedKey in after)) nested[nestedKey] = null;
			}
			if (Object.keys(nested).length > 0) patch[key] = nested;
		} else if (!(key in baseline) ? value !== undefined : !sameValue(baseline[key], value)) {
			patch[key] = value;
		}
	}
	return patch;
}

/** Applies a patch produced by `diffSettings` to a baseline, returning a new baseline. */
export function applySettingsPatch(baseline: AnySettings, patch: AnySettings): AnySettings {
	const next = snapshotSettings(baseline);
	for (const [key, value] of Object.entries(patch)) {
		if (isSettingsMapField(key)) {
			const merged = { ...asMap(next[key]) };
			for (const [nestedKey, nestedValue] of Object.entries(asMap(value))) {
				if (nestedValue === null) delete merged[nestedKey];
				else merged[nestedKey] = nestedValue;
			}
			next[key] = merged;
		} else {
			next[key] = value;
		}
	}
	return next;
}
