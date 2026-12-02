import {
	MessageUpdateType,
	MessageUpdateStatus,
	MessageToolUpdateType,
	type MessageUpdate,
} from "$lib/types/MessageUpdate";
import { paymentErrorNotice } from "$lib/utils/paymentErrors";
import { Lexer, type Token } from "marked";
import type { types, ViewStateValue } from "@slack/bolt";
import type {
	ElicitationField,
	ElicitationRequestPayload,
	ElicitationValue,
} from "$lib/types/McpElicitation";

type KnownBlock = types.KnownBlock;
type ModalView = types.ModalView;

export const ANSWER_ACTION = "ml_intern_answer";
export const ANSWER_VIEW = "ml_intern_answers";
export const STOP_ACTION = "ml_intern_stop";
export const RESUME_ACTION = "ml_intern_resume";
export const GRANT_BUDGET_ACTION = "ml_intern_grant_budget";

const BUDGET_REPLY_FILLER_WORDS = new Set([
	"a",
	"an",
	"and",
	"approve",
	"approved",
	"be",
	"budget",
	"bump",
	"cap",
	"confirm",
	"dollar",
	"dollars",
	"for",
	"grant",
	"i",
	"increase",
	"is",
	"it",
	"let",
	"lets",
	"limit",
	"make",
	"max",
	"new",
	"ok",
	"okay",
	"please",
	"pls",
	"plz",
	"raise",
	"set",
	"session",
	"spend",
	"spending",
	"sure",
	"thanks",
	"thank",
	"that",
	"the",
	"to",
	"ty",
	"up",
	"use",
	"usd",
	"yes",
	"you",
]);

export function isBudgetRequest(request: ElicitationRequestPayload): boolean {
	return (request.fields ?? []).some(
		(f) => f.kind === "select" && f.options.some((o) => o.setBudgetUsd !== undefined)
	);
}

/**
 * Recognizes a short Slack reply whose intent is setting a dollar budget (e.g. "$10", "set budget to $10").
 * Longer or multi-number requests return undefined so normal follow-ups are never hijacked.
 */
export function parseTypedBudgetReply(
	text: string
): { kind: "amount"; usd: number } | { kind: "invalid" } | undefined {
	const cleaned = text.replace(/<@[^>]+>/g, " ").trim();
	if (!cleaned || cleaned.length > 80) return;
	const currencyPattern =
		/(-?)\s*(?:\$|\busd\s*)(-?\d+(?:,\d{3})*(?:\.\d+)?)|(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:\$|\busd\b|dollars?\b)/gi;
	const matches = [...cleaned.matchAll(currencyPattern)];
	if (matches.length !== 1) return;
	const match = matches[0];
	const rawNumber = match[2] ?? match[3] ?? "";
	const sign = match[1] === "-" ? -1 : 1;
	const parsed = sign * Number(rawNumber.replace(/,/g, ""));
	const remainder = `${cleaned.slice(0, match.index)}${cleaned.slice((match.index ?? 0) + match[0].length)}`;
	const words = remainder
		.toLowerCase()
		.replace(/[.,!?:;'"()\-/]+/g, " ")
		.trim()
		.split(/\s+/)
		.filter(Boolean);
	if (!words.every((w) => BUDGET_REPLY_FILLER_WORDS.has(w))) return;
	if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 10_000) return { kind: "invalid" };
	const usd = Math.round(parsed * 100) / 100;
	if (usd <= 0) return { kind: "invalid" };
	return { kind: "amount", usd };
}

export function budgetConfirmBlocks(
	usd: number,
	threadId: string,
	elicitationId: string,
	confirmId: string
): KnownBlock[] {
	const formatted = `$${usd.toFixed(2)}`;
	return [
		{
			type: "section",
			text: plain(
				`Typed amounts in Slack do not change the compute budget automatically. Click below to confirm setting the budget to ${formatted}, or choose an option on the question card above.`
			),
		},
		{
			type: "actions",
			elements: [
				{
					type: "button",
					action_id: GRANT_BUDGET_ACTION,
					style: "primary",
					text: plain(`Grant ${formatted}?`.slice(0, 75)),
					value: JSON.stringify({ threadId, elicitationId, confirmId }),
					confirm: {
						title: plain("Approve compute budget"),
						text: plain(`Set budget to ${formatted} for this ML Intern session`),
						confirm: plain("Confirm"),
						deny: plain("Cancel"),
					},
				},
			],
		},
	];
}

const plain = (text: string) => ({ type: "plain_text" as const, text, emoji: false });
/** Slack mrkdwn has no Markdown table syntax. Preserve each row as labeled fields. */
function readableTables(text: string): string {
	return Lexer.lex(text, { gfm: true })
		.map((token) => {
			if (token.type !== "table") return token.raw;
			// Models sometimes mix Slack links into Markdown tables. Protect the link's
			// pipe before parsing columns; leave fenced code and non-table text alone.
			const normalized = token.raw.replace(
				/<(https?:\/\/[^>|]+)\|([^>]+)>/g,
				(_match: string, url: string, label: string) => `[${label.replace(/\|/g, "\\|")}](${url})`
			);
			const table = Lexer.lex(normalized, { gfm: true })[0];
			if (table.type !== "table") return token.raw;
			return (
				table.rows
					.map((row: Array<{ text: string }>) =>
						row.map((cell, i) => `**${table.header[i].text}:** ${cell.text}`).join("\n")
					)
					.join("\n\n") + "\n\n"
			);
		})
		.join("");
}

export function chunks(text: string, size = 2800): string[] {
	if (!Number.isInteger(size) || size < 1) throw new Error("Invalid chunk size");
	let remaining = readableTables(text || "No response text.");
	const parts: string[] = [];
	while (Array.from(remaining).length > size) {
		const window = Array.from(remaining).slice(0, size).join("");
		// Prefer complete paragraphs, then sentences, lines and finally words.
		let cut = 0;
		for (const pattern of [/\n\s*\n/g, /[.!?][”"')\]]*\s+/g, /\n/g, /\s+/g]) {
			const matches = [...window.matchAll(pattern)];
			const match = matches.at(-1);
			if (match) {
				cut = (match.index ?? 0) + match[0].length;
				break;
			}
		}
		if (!cut) cut = window.length;
		parts.push(remaining.slice(0, cut));
		remaining = remaining.slice(cut);
	}
	if (remaining) parts.push(remaining);
	return parts;
}

export function visibleText(text: string): string {
	return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

function failureStatus(updates: MessageUpdate[] = []) {
	const error = updates.findLast(
		(update) =>
			update.type === MessageUpdateType.Status && update.status === MessageUpdateStatus.Error
	);
	return error?.type === MessageUpdateType.Status ? error : undefined;
}

/** The Hub refused the account's token, which a retry alone cannot fix. */
export function loginRejected(updates?: MessageUpdate[]): boolean {
	return failureStatus(updates)?.statusCode === 401;
}

/** One line for a failed run. Unknown errors stay generic: the thread may be shared. */
export function runFailureText(updates: MessageUpdate[] = []): string {
	const status = failureStatus(updates);
	const reason =
		status?.statusCode === 402
			? (paymentErrorNotice(status.errorCode) ??
				"Your Hugging Face account is out of inference credits. Add credits, then retry.")
			: status?.statusCode === 401
				? "Your Hugging Face login is no longer valid. Mention me again to reconnect."
				: status?.statusCode === 429
					? "Hugging Face rate-limited this request. Wait a minute, then retry."
					: undefined;
	return reason ? `The run failed. ${reason}` : "The run failed. You can resume it below.";
}

/** Render Markdown as Slack mrkdwn. Model-authored Slack mentions stay escaped unless the user is listed. */
export function slackMarkdown(text: string, mentions: readonly string[] = []): string {
	const escape = (value: string) =>
		value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	// Marked escapes inline text; decode its entities once before Slack escaping.
	const inlineText = (value: string) =>
		escape(
			value.replace(
				/&(amp|lt|gt|quot|#39);/g,
				(entity) =>
					({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" })[entity] ??
					entity
			)
		);
	const mention = (value: string) =>
		value.replace(/&lt;@([A-Z0-9]+)&gt;/g, (raw, id: string) =>
			mentions.includes(id) ? `<@${id}>` : raw
		);
	const render = (tokens: Token[] = []): string =>
		tokens
			.map((token): string => {
				switch (token.type) {
					case "space":
						return "";
					case "paragraph":
						return `${render(token.tokens)}\n\n`;
					case "heading":
						return `*${render(token.tokens)}*\n\n`;
					case "strong":
						return `*${render(token.tokens)}*`;
					case "em":
						return `_${render(token.tokens)}_`;
					case "del":
						return `~${render(token.tokens)}~`;
					case "br":
						return "\n";
					case "code":
						return `\`\`\`\n${escape(token.text)}\n\`\`\`\n\n`;
					case "codespan":
						return `\`${inlineText(token.text)}\``;
					case "blockquote":
						return (
							render(token.tokens)
								.trim()
								.split("\n")
								.map((line) => `> ${line}`)
								.join("\n") + "\n\n"
						);
					case "list":
						return (
							token.items
								.map(
									(item: { tokens: Token[]; task?: boolean; checked?: boolean }, index: number) => {
										const prefix = token.ordered ? `${Number(token.start) + index}.` : "•";
										const body = render(item.tokens).trim().replace(/\n/g, "\n  ");
										return `${prefix} ${item.task ? (item.checked ? "☑ " : "☐ ") : ""}${body}`;
									}
								)
								.join("\n") + "\n\n"
						);
					case "link": {
						const label = render(token.tokens).replace(/\|/g, " ");
						if (!/^https?:\/\//i.test(token.href)) return label;
						const url = escape(token.href).replace(/\|/g, "%7C");
						return label === url ? `<${url}>` : `<${url}|${label}>`;
					}
					case "image":
						return /^https?:\/\//i.test(token.href)
							? `<${escape(token.href).replace(/\|/g, "%7C")}|${escape(token.text).replace(/\|/g, " ") || "Image"}>`
							: escape(token.text);
					case "hr":
						return "———\n\n";
					case "html":
						return escape(token.raw);
					case "def":
						return "";
					default:
						return "tokens" in token && token.tokens
							? render(token.tokens)
							: mention(inlineText("text" in token ? token.text : token.raw));
				}
			})
			.join("");
	return render(Lexer.lex(readableTables(text), { gfm: true })).trim();
}

export function messageBlocks(
	text: string,
	actions: Array<{ id: string; label: string; value: string }> = [],
	mentions: readonly string[] = []
): KnownBlock[] {
	const formatted = slackMarkdown(text, mentions);
	return [
		{
			type: "section",
			text:
				formatted.length <= 3000
					? { type: "mrkdwn", text: formatted, verbatim: true }
					: plain(text),
		},
		...(actions.length
			? [
					{
						type: "actions" as const,
						elements: actions.map((a) => ({
							type: "button" as const,
							action_id: a.id,
							text: plain(a.label),
							value: a.value,
							...(a.id === STOP_ACTION ? { style: "danger" as const } : {}),
							...(a.id === RESUME_ACTION
								? {
										confirm: {
											title: plain("Retry this request?"),
											text: plain(
												"This regenerates the original request and may repeat compute. Inspect existing jobs before retrying."
											),
											confirm: plain("Retry"),
											deny: plain("Cancel"),
										},
									}
								: {}),
						})),
					},
				]
			: []),
	];
}

/** Full question/option copy remains visible; Slack's short option labels carry opaque indices. */
export function questionModal(request: ElicitationRequestPayload, threadId: string): ModalView {
	const blocks: KnownBlock[] = [
		{
			type: "section",
			text: plain(
				"Answers to assistant questions will be shared in this Slack thread when submitted."
			),
		},
	];
	for (const [index, field] of (request.fields ?? []).entries()) {
		const key = `q${index}`;
		if (index) blocks.push({ type: "divider" });
		blocks.push(...fieldBlocks(field, index));
		const label = plain((field.title ?? field.name).slice(0, 150));
		if (field.kind === "select") {
			const options = field.options.map((option, i) => ({
				text: plain(
					`${choiceLetter(i)}. ${option.setBudgetUsd !== undefined ? `$${option.setBudgetUsd.toFixed(2)} budget` : option.label}`.slice(
						0,
						75
					)
				),
				value: String(i),
			}));
			if (field.allowOther) options.push({ text: plain("Other (write below)"), value: "other" });
			const defaults = [field.default ?? []]
				.flat()
				.map((value) => options[field.options.findIndex((option) => option.value === value)])
				.filter((option) => option !== undefined);
			blocks.push({
				type: "input",
				block_id: key,
				label,
				optional: !field.required,
				element: field.multiple
					? {
							type: "multi_static_select",
							action_id: "answer",
							options,
							...(defaults.length ? { initial_options: defaults } : {}),
						}
					: {
							type: "static_select",
							action_id: "answer",
							options,
							...(defaults[0] ? { initial_option: defaults[0] } : {}),
						},
			});
			if (field.allowOther)
				blocks.push({
					type: "input",
					block_id: `${key}_other`,
					optional: true,
					label: plain("Your own answer"),
					element: { type: "plain_text_input", action_id: "answer", max_length: 200 },
				});
		} else if (field.kind === "boolean") {
			blocks.push({
				type: "input",
				block_id: key,
				label,
				optional: !field.required,
				element: {
					type: "static_select",
					action_id: "answer",
					options: ["true", "false"].map((value) => ({
						text: plain(value === "true" ? "Yes" : "No"),
						value,
					})),
				},
			});
		} else {
			blocks.push({
				type: "input",
				block_id: key,
				label,
				optional: !field.required,
				element: {
					type: "plain_text_input",
					action_id: "answer",
					max_length: Math.min(field.kind === "string" ? (field.maxLength ?? 3000) : 100, 3000),
				},
			});
		}
	}
	if (!blocks.length || blocks.length > 100)
		throw new Error("This question cannot fit in a Slack form.");
	return {
		type: "modal",
		callback_id: ANSWER_VIEW,
		title: plain("ML Intern question"),
		submit: plain("Share answers"),
		close: plain("Later"),
		private_metadata: JSON.stringify({ threadId, elicitationId: request.elicitationId }),
		blocks,
	};
}

export function readAnswers(
	request: ElicitationRequestPayload,
	values: Record<string, Record<string, ViewStateValue>>
): { content: Record<string, ElicitationValue>; errors: Record<string, string> } {
	const content: Record<string, ElicitationValue> = {};
	const errors: Record<string, string> = {};
	for (const [index, field] of (request.fields ?? []).entries()) {
		const key = `q${index}`;
		const input = values[key]?.answer;
		if (field.kind === "select") {
			const picked = field.multiple
				? (input?.selected_options ?? [])
				: input?.selected_option
					? [input.selected_option]
					: [];
			const selected: string[] = [];
			for (const option of picked) {
				if (option.value === "other" && field.allowOther) {
					const other = values[`${key}_other`]?.answer?.value?.trim();
					if (!other) errors[`${key}_other`] = "Write your answer here.";
					else if (
						field.options.some((o) => o.setBudgetUsd !== undefined) &&
						(/\$\s*\d|\d\s*\$|\busd\s*-?\d|-?\d\s*usd\b/i.test(other) ||
							parseTypedBudgetReply(other) !== undefined)
					) {
						errors[`${key}_other`] =
							"Typed amounts do not set the budget. Choose one of the budget options above.";
					} else selected.push(other);
				} else {
					const n = Number(option.value);
					if (!/^\d+$/.test(option.value) || !field.options[n])
						errors[key] = "Choose one of the offered options.";
					else selected.push(field.options[n].value);
				}
			}
			if (field.required && !selected.length && !errors[`${key}_other`])
				errors[key] = "Choose an answer.";
			if (selected.length) content[field.name] = field.multiple ? selected : selected[0];
		} else if (field.kind === "boolean") {
			const selected = input?.selected_option?.value;
			if (selected === "true" || selected === "false") content[field.name] = selected === "true";
			else if (field.required) errors[key] = "Choose Yes or No.";
		} else {
			const value = input?.value?.trim();
			if (!value) {
				if (field.required) errors[key] = "Enter an answer.";
				continue;
			}
			if (field.kind === "number") {
				const number = Number(value);
				if (
					!Number.isFinite(number) ||
					(field.integer && !Number.isInteger(number)) ||
					(field.minimum !== undefined && number < field.minimum) ||
					(field.maximum !== undefined && number > field.maximum)
				)
					errors[key] = "Enter a number within the requested range.";
				else content[field.name] = number;
			} else content[field.name] = value;
		}
	}
	return { content, errors };
}

export const PICK_ACTION = "ml_intern_pick_";
export function inlineField(request: ElicitationRequestPayload) {
	const field = request.fields?.[0];
	return request.fields?.length === 1 &&
		field?.kind === "select" &&
		!field.multiple &&
		field.options.length <= 5
		? field
		: undefined;
}
function optionLabel(option: { label: string; setBudgetUsd?: number }): string {
	return option.setBudgetUsd === undefined
		? option.label
		: `Set budget to $${option.setBudgetUsd.toFixed(2)}`;
}
function questionText(text: string) {
	return {
		type: "mrkdwn" as const,
		text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
	};
}
function choiceLetter(index: number): string {
	let label = "";
	for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
		label = String.fromCharCode(65 + ((n - 1) % 26)) + label;
	return label;
}
export const SELECT_ACTION = "ml_intern_select_";
export const SUBMIT_ACTION = "ml_intern_submit";
export function inlineQuestions(request: ElicitationRequestPayload) {
	const fields = request.fields ?? [];
	return (
		fields.length > 1 &&
		fields.length <= 5 &&
		fields.every(
			(f) => f.kind === "select" && !f.multiple && f.options.length > 0 && f.options.length <= 5
		)
	);
}
export function selectedAnswers(
	request: ElicitationRequestPayload,
	choices: Record<string, number> = {}
): Record<string, ElicitationValue> | undefined {
	if (!inlineQuestions(request)) return;
	const content: Record<string, ElicitationValue> = {};
	for (const [i, field] of (request.fields ?? []).entries()) {
		if (field.kind !== "select") return;
		const index = choices[String(i)];
		if (!Number.isInteger(index) || !field.options[index]) return;
		content[field.name] = field.options[index].value;
	}
	return content;
}
export function questionFormLabel(request: ElicitationRequestPayload): string | undefined {
	const field = inlineField(request);
	if (inlineQuestions(request))
		return request.fields?.some((f) => f.kind === "select" && f.allowOther)
			? "Other answers"
			: undefined;
	return field ? (field.allowOther ? "Other answer" : undefined) : "Answer questions";
}
function fieldBlocks(field: ElicitationField, index: number): KnownBlock[] {
	const blocks: KnownBlock[] = [];
	for (const part of chunks(`${index + 1}. ${field.description || field.title || field.name}`))
		blocks.push({ type: "section", text: questionText(part) });
	if (field.kind === "select")
		for (const [i, option] of field.options.entries()) {
			for (const part of chunks(
				`${choiceLetter(i)}. *${optionLabel(option)}*${option.description ? `\n${option.description}` : ""}`
			))
				blocks.push({ type: "section", text: questionText(part) });
		}
	return blocks;
}
function answerLabel(field: ElicitationField, value: ElicitationValue): string {
	const option = field.kind === "select" && field.options.find((o) => o.value === value);
	if (option) return optionLabel(option);
	return typeof value === "boolean" ? (value ? "Yes" : "No") : String(value);
}
/** answered or skipped: each question with only what was chosen, the unpicked options dropped */
export function confirmedQuestionBlocks(
	request: ElicitationRequestPayload,
	/** omitted when the question was skipped */
	content?: Record<string, ElicitationValue>
): KnownBlock[] {
	return [
		...(request.fields ?? []).flatMap((field, index) => {
			const answer = content?.[field.name];
			const answers = answer === undefined ? [] : Array.isArray(answer) ? answer : [answer];
			const text = [
				`${index + 1}. ${field.description || field.title || field.name}`,
				...answers.map((value) => `✅ ${answerLabel(field, value)}`),
				...(content && !answers.length ? ["_No answer_"] : []),
			].join("\n");
			return chunks(text).map((part) => ({ type: "section" as const, text: questionText(part) }));
		}),
		{ type: "divider" as const },
	];
}
export function questionBlocks(
	request: ElicitationRequestPayload,
	threadId: string,
	choices: Record<string, number> = {},
	revision = 0
): KnownBlock[] {
	const blocks: KnownBlock[] = [
		{
			type: "section",
			text: plain(
				"Please choose how to proceed. Only the person who started this task can submit answers. Confirmed answers will be shared in this thread."
			),
		},
	];
	for (const [index, field] of (request.fields ?? []).entries()) {
		blocks.push({ type: "divider" }, ...fieldBlocks(field, index));
		if (inlineQuestions(request) && field.kind === "select")
			blocks.push({
				type: "actions",
				elements: field.options.map((option, i) => ({
					type: "button",
					action_id: `${SELECT_ACTION}${index}_${i}`,
					text: plain(
						`${choices[String(index)] === i ? "✓ " : ""}${choiceLetter(i)}. ${optionLabel(option)}`.slice(
							0,
							75
						)
					),
					...(choices[String(index)] === i ? { style: "primary" as const } : {}),
					value: JSON.stringify({
						threadId,
						elicitationId: request.elicitationId,
						fieldIndex: index,
						optionIndex: i,
					}),
				})),
			});
	}
	const field = inlineField(request);
	if (field)
		blocks.push({
			type: "actions",
			elements: field.options.map((option, i) => ({
				type: "button",
				action_id: `${PICK_ACTION}${i}`,
				text: plain(`${choiceLetter(i)}. ${optionLabel(option)}`.slice(0, 75)),
				...(field.default === option.value ? { style: "primary" as const } : {}),
				value: JSON.stringify({ threadId, elicitationId: request.elicitationId, optionIndex: i }),
				confirm: {
					title: plain(
						option.setBudgetUsd !== undefined ? "Approve compute budget" : "Confirm answer"
					),
					text: plain(
						option.setBudgetUsd !== undefined
							? `${optionLabel(option)} for this ML Intern session`
							: `${optionLabel(option)}\nYour answer will be shared in this thread.`
					),
					confirm: plain("Confirm"),
					deny: plain("Cancel"),
				},
			})),
		});
	if (inlineQuestions(request)) {
		const content = selectedAnswers(request, choices);
		if (content) {
			const confirmation = (request.fields ?? [])
				.map((field, i) => {
					if (field.kind !== "select") return "";
					const option = field.options[choices[String(i)]];
					return `${i + 1}: ${choiceLetter(choices[String(i)])}${option.setBudgetUsd !== undefined ? ` — Set budget to $${option.setBudgetUsd.toFixed(2)}` : ""}`;
				})
				.join("\n");
			blocks.push({
				type: "actions",
				elements: [
					{
						type: "button",
						action_id: SUBMIT_ACTION,
						style: "primary",
						text: plain("Submit answers"),
						value: JSON.stringify({ threadId, elicitationId: request.elicitationId, revision }),
						confirm: {
							title: plain("Confirm answers"),
							text: plain(
								`${confirmation}\nSubmit these selections and share them in this thread?`
							),
							confirm: plain("Submit"),
							deny: plain("Cancel"),
						},
					},
				],
			});
		} else
			blocks.push({
				type: "context",
				elements: [plain("Choose one answer for each question, then submit them together.")],
			});
	}
	blocks.push({ type: "divider" });
	// Large forms remain available in the modal; never exceed Slack's 50-block message limit.
	return blocks.length <= 45
		? blocks
		: [
				{
					type: "section",
					text: plain(
						"This question is too long to display in full. Choose an option below or open the question form if available. Confirmed answers will be shared in this thread."
					),
				},
				...blocks.filter((block) => block.type === "actions"),
				{ type: "divider" },
			];
}
export function createdSpaceLinks(updates: MessageUpdate[] = []): string[] {
	const links = new Set<string>();
	const calls = new Map<string, Record<string, string | number | boolean>>();
	for (const update of updates) {
		if (
			update.type === MessageUpdateType.Tool &&
			update.subtype === MessageToolUpdateType.Call &&
			update.call.name === "create_repo"
		)
			calls.set(update.uuid, update.call.parameters);
		if (
			update.type !== MessageUpdateType.Tool ||
			update.subtype !== MessageToolUpdateType.Result ||
			update.result.status !== "success" ||
			update.result.call.name !== "create_repo"
		)
			continue;
		const uri = calls.get(update.uuid)?.uri ?? update.result.call.parameters.uri;
		if (typeof uri !== "string") continue;
		const match = /^hf:\/\/spaces\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(uri);
		if (match) links.add(`https://huggingface.co/spaces/${match[1]}`);
	}
	return [...links].slice(-3);
}

/** Keep all observed public prose, including when a resumed generation replaces its content. */
export function retainPublicUpdates(
	previous: string,
	snapshot: string,
	content: string
): { text: string; snapshot: string } {
	const current = visibleText(content.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "\n\n"));
	if (!current || current === snapshot || snapshot.startsWith(current))
		return { text: previous, snapshot };
	const text =
		snapshot && current.startsWith(snapshot)
			? previous + current.slice(snapshot.length)
			: previous
				? `${previous}\n\n${current}`
				: current;
	return { text, snapshot: current };
}
