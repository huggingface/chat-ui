import type { Document } from "mongodb";
import { collections } from "$lib/server/database";
import { authCondition } from "$lib/server/auth";
import { config } from "$lib/server/config";
import type { SettingsEditable } from "$lib/types/Settings";
import { resolveStreamingMode } from "$lib/utils/messageUpdates";
import { isSettingsMapField } from "$lib/utils/settingsPatch";
import { assertBillingTargetChange, parseSettingsPayload } from "$lib/server/settingsValidation";
import { z } from "zod";
import { error } from "@sveltejs/kit";
import { settingsSchema } from "$lib/server/settingsValidation";

/**
 * Per-model maps accept `null` for a key in partial updates: it deletes that
 * model's entry without touching the other models.
 */
const nullableMap = <T extends z.ZodTypeAny>(value: T) =>
	z.record(z.union([value, z.null()])).optional();

const partialSettingsSchema = settingsSchema
	.innerType()
	.partial()
	.extend({
		customPrompts: nullableMap(z.string()),
		customPromptsEnabled: nullableMap(z.boolean()),
		multimodalOverrides: nullableMap(z.boolean()),
		toolsOverrides: nullableMap(z.boolean()),
		artifactsOverrides: nullableMap(z.boolean()),
		hidePromptExamples: nullableMap(z.boolean()),
		providerOverrides: nullableMap(z.string()),
		reasoningEffortOverrides: nullableMap(z.enum(["low", "medium", "high"])),
		reasoningOverrides: nullableMap(z.boolean()),
	});

type NestedPatch = Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A payload sent with `partial: true` only carries the fields the client changed. */
export function isPartialSettingsPayload(body: unknown): boolean {
	return isPlainObject(body) && body.partial === true;
}

/**
 * Merges `patch` into the stored map `field`, key by key. Keys set to `null`
 * are removed. Done with `$objectToArray`/`$arrayToObject` rather than dotted
 * paths, so model ids containing "." (e.g. "meta-llama/Llama-3.1-8B") are
 * treated as literal keys.
 */
function mergeMapExpression(field: string, patch: NestedPatch): Document {
	const removed: string[] = [];
	const added: { k: string; v: unknown }[] = [];
	for (const [key, value] of Object.entries(patch)) {
		removed.push(key);
		if (value !== null) added.push({ k: key, v: value });
	}
	return {
		$arrayToObject: {
			$concatArrays: [
				{
					$filter: {
						input: { $objectToArray: { $ifNull: [`$${field}`, {}] } },
						as: "entry",
						cond: { $not: [{ $in: ["$$entry.k", { $literal: removed }] }] },
					},
				},
				{ $literal: added },
			],
		},
	};
}

async function savePartialSettings(locals: App.Locals, body: Record<string, unknown>) {
	const result = partialSettingsSchema.safeParse(body);
	if (!result.success) {
		const detail = result.error.issues
			.map((issue) => `${issue.path.join(".") || "settings"}: ${issue.message}`)
			.join("; ");
		error(400, detail || "Invalid settings");
	}
	const { welcomeModalSeen, mlInternOnboardingSeen, ...parsed } = result.data;

	// Only touch fields the client actually sent (and that validation kept).
	const changes: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (key in body && value !== undefined) changes[key] = value;
	}

	if (config.isHuggingChat) {
		for (const key of ["multimodalOverrides", "toolsOverrides", "reasoningOverrides"]) {
			if (key in changes) changes[key] = {};
		}
	}

	if ("streamingMode" in changes) {
		changes.streamingMode = resolveStreamingMode(changes);
	}

	if ("billingOrganization" in changes || "billingResourceGroup" in changes) {
		await assertBillingTargetChange(locals, {
			billingOrganization: changes.billingOrganization as string | undefined,
			billingResourceGroup: changes.billingResourceGroup as string | undefined,
		});
	}

	const setStage: Document = { updatedAt: "$$NOW" };
	for (const [key, value] of Object.entries(changes)) {
		if (isSettingsMapField(key) && isPlainObject(value)) {
			setStage[key] = mergeMapExpression(key, value);
		} else {
			setStage[key] = { $literal: value };
		}
	}
	if (welcomeModalSeen) setStage.welcomeModalSeenAt = "$$NOW";
	if (mlInternOnboardingSeen) setStage.mlInternOnboardingSeenAt = "$$NOW";
	setStage.createdAt = { $ifNull: ["$createdAt", "$$NOW"] };

	await collections.settings.updateOne(authCondition(locals), [{ $set: setStage }], {
		upsert: true,
	});
}

async function saveFullSettings(locals: App.Locals, body: unknown) {
	const { welcomeModalSeen, mlInternOnboardingSeen, ...parsedSettings } =
		parseSettingsPayload(body);
	const streamingMode = resolveStreamingMode(parsedSettings);

	if (config.isHuggingChat) {
		parsedSettings.multimodalOverrides = {};
		parsedSettings.toolsOverrides = {};
		parsedSettings.reasoningOverrides = {};
	}

	await assertBillingTargetChange(locals, parsedSettings);

	const settings = {
		...parsedSettings,
		streamingMode,
	} satisfies SettingsEditable;

	await collections.settings.updateOne(
		authCondition(locals),
		{
			$set: {
				...settings,
				...(welcomeModalSeen && { welcomeModalSeenAt: new Date() }),
				...(mlInternOnboardingSeen && { mlInternOnboardingSeenAt: new Date() }),
				updatedAt: new Date(),
			},
			$setOnInsert: {
				createdAt: new Date(),
			},
		},
		{ upsert: true }
	);
}

/**
 * Persists user settings. Full snapshots (older clients, API callers) replace
 * the stored fields as before. Payloads marked `partial: true` only update the
 * fields they carry, and merge per-model maps key by key.
 */
export async function saveUserSettings(locals: App.Locals, body: unknown): Promise<void> {
	if (isPartialSettingsPayload(body)) {
		await savePartialSettings(locals, body as Record<string, unknown>);
		return;
	}
	await saveFullSettings(locals, body);
}
