import { randomUUID } from "crypto";
import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { logger } from "$lib/server/logger";
import type { ElicitationField, ElicitationRequestPayload } from "$lib/types/McpElicitation";
import type { ElicitationSink } from "$lib/server/mcp/elicitation";
import { MessageElicitationUpdateType, MessageUpdateType } from "$lib/types/MessageUpdate";

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 4;
const MIN_OPTIONS = 2;
/** Shown whole, so these only turn away the absurd — over them the call is refused, never cut. */
const MAX_TEXT_CHARS = 4_000;
// A label is also the answer's value: every question fully picked at this length must stay
// under validateElicitationContent's answer ceiling, or the user could not send it.
const MAX_LABEL_CHARS = 500;
const MAX_HEADER_CHARS = MAX_LABEL_CHARS;

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export const askUserQuestionTool = {
	type: "function" as const,
	function: {
		name: ASK_USER_QUESTION_TOOL_NAME,
		description:
			"Put a decision to the user as options they can click, and wait for the answer. " +
			"Use it when the request has more than one sensible reading and those readings " +
			"lead to materially different work — which framing, which scope, which of several " +
			"approaches. Prefer it to asking in prose, which cannot be answered with a click. " +
			"Not for something you can look up, a choice with an obvious default, or anything " +
			"the user has already told you. " +
			"It is shown in a small panel, often on a phone, and everything you write is shown in " +
			"full: ask in a sentence or two, keep each label to a few words, and put the detail " +
			"and trade-off in the option's description.",
		parameters: {
			type: "object",
			properties: {
				questions: {
					type: "array",
					minItems: 1,
					maxItems: MAX_QUESTIONS,
					description: "The decisions to put to the user, at most four.",
					items: {
						type: "object",
						properties: {
							question: {
								type: "string",
								description:
									"The complete question in a sentence or two, ending in a question mark.",
							},
							header: {
								type: "string",
								description:
									'Short label naming the decision, around 12 characters (e.g. "Database").',
							},
							multiSelect: {
								type: "boolean",
								description: "Whether more than one option may be chosen.",
							},
							options: {
								type: "array",
								minItems: MIN_OPTIONS,
								maxItems: MAX_OPTIONS,
								items: {
									type: "object",
									properties: {
										label: {
											type: "string",
											description:
												"The choice, in a few words — details belong in the description. In a budget question, a label that names a dollar amount must carry setBudgetUsd.",
										},
										description: {
											type: "string",
											description:
												"What picking this means, and its trade-off, in a sentence or two. What the choice costs goes here, not in the label.",
										},
										setBudgetUsd: {
											type: "number",
											description:
												"ML sessions with a compute budget only: if the user picks this option, the session budget is set to this many dollars. The option's title is generated from the amount and your label is ignored — put the trade-off in the description. Use the smallest whole amount that covers the run you are proposing.",
										},
									},
									required: ["label", "description"],
								},
							},
						},
						required: ["question", "header", "options", "multiSelect"],
					},
				},
			},
			required: ["questions"],
		},
	},
};

// Model-authored, so the same display rules as server-authored text apply.
const cleanText = (value: unknown): string =>
	typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";

/** Never cut: `tooLong` turns over-long text away before anything reads it. */
const asText = (value: unknown, max: number): string | undefined => {
	const cleaned = cleanText(value);
	return cleaned && cleaned.length <= max ? cleaned : undefined;
};

/** Why a question cannot be shown as written, phrased for the model to fix and re-issue. */
function tooLong(q: Record<string, unknown> | null, n: number): string | undefined {
	const over = (value: unknown, max: number, what: string, fix: string) => {
		const length = cleanText(value).length;
		return length > max
			? `${what} is ${length} characters, over the ${max} limit — ${fix}`
			: undefined;
	};
	const found =
		over(q?.question, MAX_TEXT_CHARS, `question ${n}`, "ask it in a sentence or two") ??
		over(
			q?.header,
			MAX_HEADER_CHARS,
			`question ${n}'s header`,
			"name the decision in a word or two"
		);
	if (found) return found;
	const rawOptions = Array.isArray(q?.options) ? q.options : [];
	for (const [i, rawOption] of rawOptions.entries()) {
		const option = rawOption as Record<string, unknown> | null;
		const what = `question ${n} option ${i + 1}`;
		const problem =
			over(
				option?.label,
				MAX_LABEL_CHARS,
				`${what}'s label`,
				"keep the label to a few words and move the detail into its description"
			) ??
			over(
				option?.description,
				MAX_TEXT_CHARS,
				`${what}'s description`,
				"say what picking it means in a sentence or two"
			);
		if (problem) return problem;
	}
	return undefined;
}

/** Positive dollar amount named in an option label (e.g. "$5", "$0.50"); "$0" declines a raise. */
function labelHasPositiveDollar(label: string): boolean {
	for (const match of label.matchAll(/\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g)) {
		const amount = Number(match[1].replace(/,/g, ""));
		if (Number.isFinite(amount) && amount > 0) return true;
	}
	return false;
}

export type NormalizedAsk =
	| { ok: true; payload: Omit<ElicitationRequestPayload, "elicitationId"> }
	| { ok: false; reason: string };

/**
 * Each question becomes one select field, so the form, its validation and the settled
 * transcript row are the ones elicitation already uses.
 */
export function normalizeAskUserQuestion(args: unknown): NormalizedAsk {
	const questions = (args as { questions?: unknown } | null)?.questions;
	if (!Array.isArray(questions) || questions.length === 0) {
		return { ok: false, reason: "no questions were given" };
	}
	if (questions.length > MAX_QUESTIONS) {
		return { ok: false, reason: `too many questions (${questions.length})` };
	}

	const fields: ElicitationField[] = [];
	for (const [index, raw] of questions.entries()) {
		const q = raw as Record<string, unknown> | null;
		const lengthProblem = tooLong(q, index + 1);
		if (lengthProblem) return { ok: false, reason: lengthProblem };
		const question = asText(q?.question, MAX_TEXT_CHARS);
		if (!question) return { ok: false, reason: `question ${index + 1} has no text` };

		const options: Array<{
			value: string;
			label: string;
			description?: string;
			setBudgetUsd?: number;
		}> = [];
		const rawOptions = Array.isArray(q?.options) ? q.options : [];
		for (const rawOption of rawOptions) {
			const option = rawOption as Record<string, unknown>;
			const modelLabel = asText(option?.label, MAX_LABEL_CHARS);
			// Model-proposed, user-applied: the amount survives only if it is a sane
			// number of dollars.
			const rawBudget = option?.setBudgetUsd;
			const setBudgetUsd =
				typeof rawBudget === "number" && Number.isFinite(rawBudget) && rawBudget > 0
					? Math.min(10_000, Math.round(rawBudget * 100) / 100)
					: undefined;
			// A grant option's title is generated from the amount, and the model's
			// label is ignored outright — not even salvaged as a description — so
			// no authored text can say "$1" over a field that applies something
			// else. The description is the model's one voice on these options.
			const label =
				setBudgetUsd !== undefined ? `Set budget to $${setBudgetUsd.toFixed(2)}` : modelLabel;
			// Keyed by value in the form, so a repeat would break rendering outright.
			// Canonical grant labels make two same-amount options one option.
			if (!label || options.some((o) => o.value === label)) continue;
			const description = asText(option?.description, MAX_TEXT_CHARS);
			options.push({
				value: label,
				label,
				...(description ? { description } : {}),
				...(setBudgetUsd !== undefined ? { setBudgetUsd } : {}),
			});
		}
		if (options.length < MIN_OPTIONS) {
			return { ok: false, reason: `question ${index + 1} needs at least ${MIN_OPTIONS} options` };
		}
		if (options.length > MAX_OPTIONS) options.length = MAX_OPTIONS;

		// A budget question whose options wave dollar amounts around without a
		// single setBudgetUsd is the observed failure mode: the user clicks "$5",
		// nothing reaches the ledger, and the model proceeds as if authorized.
		// Bounce it back for correction instead of showing a grant that isn't one.
		// Labels only: the label is what a click appears to grant. A description
		// that states what a choice costs is information, and rejecting it sent
		// 7% of asks back for a re-issue that had nothing to fix.
		const mentionsBudget = /budget/i.test(
			`${question} ${asText(q?.header, MAX_HEADER_CHARS) ?? ""}`
		);
		const hasDollarLabel = options.some((o) => /\$\s*\d/.test(o.label));
		const hasGrantOption = options.some((o) => o.setBudgetUsd !== undefined);
		const hasUnfundedDollarOption = options.some(
			(o) => o.setBudgetUsd === undefined && labelHasPositiveDollar(o.label)
		);
		if (mentionsBudget && ((hasDollarLabel && !hasGrantOption) || hasUnfundedDollarOption)) {
			return {
				ok: false,
				reason:
					`question ${index + 1} puts a dollar amount in an option label without setBudgetUsd — a dollar amount written into a label changes nothing. ` +
					"Re-issue with setBudgetUsd on every option that changes the budget; an option that declines a raise omits it, and what a choice costs goes in its description, not its label",
			};
		}

		fields.push({
			kind: "select",
			// Answers come back keyed by this, so it has to survive a JSON round trip.
			name: `q${index + 1}`,
			title: asText(q?.header, MAX_HEADER_CHARS) ?? question,
			description: question,
			required: true,
			multiple: q?.multiSelect === true,
			options,
			// The model's options are guesses; the user always keeps a way to say otherwise.
			allowOther: true,
			...(q?.multiSelect === true ? { minItems: 1 } : {}),
		});
	}

	return {
		ok: true,
		payload: {
			source: "assistant",
			server: "",
			mode: "form",
			message: fields.length === 1 ? (fields[0].description ?? "") : "A few things to decide.",
			fields,
		},
	};
}

/**
 * The budget the user's answer grants, if any: the amount attached to a chosen
 * option, never to typed "Other" text. Shared by the trusted apply hook and the
 * tool-result text so what is applied and what the model is told cannot drift.
 * With several budget-carrying options chosen, the largest wins.
 */
export function chosenBudgetUsd(
	payload: ElicitationRequestPayload,
	content: Record<string, unknown>
): number | undefined {
	let granted: number | undefined;
	for (const field of payload.fields ?? []) {
		if (field.kind !== "select") continue;
		const value = content[field.name];
		const chosen = Array.isArray(value) ? value : [value];
		for (const option of field.options) {
			if (option.setBudgetUsd === undefined) continue;
			if (!chosen.includes(option.value)) continue;
			granted = Math.max(granted ?? 0, option.setBudgetUsd);
		}
	}
	return granted;
}

export function answerToToolResult(
	payload: ElicitationRequestPayload,
	action: "accept" | "decline" | "cancel",
	content?: Record<string, unknown>
): string {
	if (action !== "accept" || !content) {
		return action === "decline"
			? "The user declined to answer. Proceed with your best judgement and say what you assumed."
			: "The user dismissed the question. Proceed with your best judgement and say what you assumed.";
	}
	const answered = (payload.fields ?? []).map((field) => {
		const value = content[field.name];
		const shown = Array.isArray(value) ? value.join(", ") : String(value ?? "");
		return `${field.description ?? field.title ?? field.name}\n${shown}`;
	});
	const granted = chosenBudgetUsd(payload, content);
	// The validator reads labels only, so a raise can still be described in an option's
	// description ("Set it to $5") with no setBudgetUsd behind it — and a model bounced for
	// a dollar label can get there just by moving the amount. Nothing is rejected for that;
	// instead the model is never left to assume the click granted anything.
	const aboutBudget = (payload.fields ?? []).some((field) =>
		/budget/i.test(`${field.title ?? ""} ${field.description ?? ""}`)
	);
	const budgetLine =
		granted !== undefined
			? `\n\nThe session compute budget is now $${granted.toFixed(2)}.`
			: aboutBudget
				? "\n\nThis answer did not change the session compute budget: only an option carrying setBudgetUsd does."
				: "";
	return `The user answered:\n\n${answered.join("\n\n")}${budgetLine}`;
}

/** Returns without waiting: nothing holds the run open, so the answer arrives later. */
export async function openAskPrompt({
	sink,
	toolUuid,
	toolCallId,
	messageId,
	args,
}: {
	sink: ElicitationSink;
	toolUuid: string;
	toolCallId: string;
	messageId: string;
	args: unknown;
}): Promise<{ opened: boolean; reason?: string }> {
	const normalized = normalizeAskUserQuestion(args);
	if (!normalized.ok) return { opened: false, reason: normalized.reason };

	const elicitationId = randomUUID();
	const request: ElicitationRequestPayload = { ...normalized.payload, elicitationId };
	const now = new Date();

	try {
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			elicitationId,
			conversationId: sink.conversationId,
			...(sink.generationId ? { generationId: sink.generationId } : {}),
			status: "pending",
			request,
			pending: { kind: "ask", messageId, toolCallId, toolUuid },
			createdAt: now,
			updatedAt: now,
		});
	} catch (err) {
		logger.error({ err }, "[ask] failed to record question");
		return { opened: false, reason: "could not be recorded" };
	}

	sink.emit({
		type: MessageUpdateType.Elicitation,
		subtype: MessageElicitationUpdateType.Request,
		request,
		toolUuid,
	});
	return { opened: true };
}
