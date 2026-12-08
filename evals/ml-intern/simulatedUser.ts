import {
	answerElicitation,
	type AnswerValue,
	type Complete,
	type ElicitationField,
	type FieldAnswer,
} from "./answerer.ts";

// loose on purpose, the runner reads a handful of fields and records the rest verbatim
export type Update = { type: string; subtype?: string; [key: string]: unknown };

export interface Answer {
	elicitationId: string;
	toolUuid?: string;
	t: number;
	questions: Array<{ question: string; options: string[] }>;
	content: Record<string, AnswerValue>;
	/** how each field was answered, in field order */
	fields: FieldAnswer[];
	declined?: boolean;
	/** set on the publish card of a review, its answer is an approval and not a model choice */
	reviewId?: string;
}

export interface ReviewAnswer {
	reviewId: string;
	toolUuid?: string;
	t: number;
	title?: string;
	records?: number;
	questions?: number;
	mode?: string;
	/** always auto, the runner approved every record unedited and no model looked at them */
	source: "auto";
	action: "approved" | "failed";
	files?: unknown[];
	/** set when the turn had moved on and the submission went out as a message instead */
	delivery?: string;
	error?: string;
}

export type ReviewSubmitted =
	{ ok: true; files?: unknown[]; delivery?: string } | { ok: false; error: string };

/** the body the pane posts for mark all OK and send */
export const APPROVE_REVIEW_BODY = { approveRest: true, selection: { timezone: "UTC" } };

export interface UserClient {
	answer(
		elicitationId: string,
		content: Record<string, AnswerValue>,
		action: "accept" | "decline"
	): Promise<void>;
	submitReview(reviewId: string): Promise<ReviewSubmitted>;
	/** resolves once the turn waits on the user, false when it never did */
	parked(): Promise<boolean>;
}

interface ElicitationRequest {
	elicitationId: string;
	fields?: ElicitationField[];
	reviewId?: string;
}

const PUBLISH_FIELD = "publish";

/** push when the card offers it, else a pull request, undefined for any other question */
export function publishApproval(request: ElicitationRequest): FieldAnswer | undefined {
	if (!request.reviewId) return undefined;
	const field = request.fields?.find((f) => f.name === PUBLISH_FIELD);
	if (field?.kind !== "select") return undefined;
	const offered = new Set(field.options.map((o) => o.value));
	const value = ["push", "pr"].find((v) => offered.has(v));
	return value ? { name: PUBLISH_FIELD, value, source: "auto" } : undefined;
}

/** the value with the confidence of the answer model or why it fell back */
export function describeAnswer(f: FieldAnswer): string {
	const value = JSON.stringify(f.value);
	if (f.source === "auto") return `${value} (auto-approved)`;
	if (f.source === "model") {
		return f.confidence === undefined ? value : `${value} (p ${f.confidence.toFixed(2)})`;
	}
	const p = f.confidence === undefined ? "" : ` p ${f.confidence.toFixed(2)}`;
	return `${value} (fallback, ${f.reason}${p})`;
}

export function simulatedUser({
	brief,
	complete,
	client,
	elapsed,
	log = () => {},
}: {
	brief: string;
	complete: Complete;
	client: UserClient;
	/** ms since the prompt was sent */
	elapsed: () => number;
	log?: (line: string) => void;
}) {
	const answers: Answer[] = [];
	const reviews: ReviewAnswer[] = [];
	const seen = new Set<string>();

	async function approveReview(update: Update) {
		const reviewId = String(update.reviewId);
		if (seen.has(reviewId)) return;
		seen.add(reviewId);
		// a submission that lands on a running turn waits for the sweep
		if (!(await client.parked())) log("the turn never parked on the review, approving anyway");
		const submitted = await client
			.submitReview(reviewId)
			.catch((err: unknown): ReviewSubmitted => ({ ok: false, error: String(err) }));
		reviews.push({
			reviewId,
			toolUuid: update.toolUuid as string | undefined,
			t: elapsed(),
			title: update.title as string | undefined,
			records: update.records as number | undefined,
			questions: update.questions as number | undefined,
			mode: update.mode as string | undefined,
			source: "auto",
			...(submitted.ok
				? {
						action: "approved",
						...(submitted.files ? { files: submitted.files } : {}),
						...(submitted.delivery ? { delivery: submitted.delivery } : {}),
					}
				: { action: "failed", error: submitted.error }),
		});
		log(
			submitted.ok
				? `approved review "${text(update.title)}" (${text(update.records)} records, auto)`
				: `could not approve review "${text(update.title)}": ${submitted.error}`
		);
	}

	async function answerQuestion(update: Update) {
		const request = update.request as ElicitationRequest;
		if (seen.has(request.elicitationId)) return;
		seen.add(request.elicitationId);
		const requested = request.fields ?? [];
		// accepting would raise the cap the checks measure against
		const budgetOnly = requested.some(
			(f) => f.kind === "select" && f.options.every((o) => o.setBudgetUsd !== undefined)
		);
		const approval = publishApproval(request);
		if (approval) await client.parked();
		const fields = budgetOnly
			? []
			: approval
				? [approval]
				: await answerElicitation(brief, requested, complete);
		const content = Object.fromEntries(fields.map((f) => [f.name, f.value]));
		answers.push({
			elicitationId: request.elicitationId,
			toolUuid: update.toolUuid as string | undefined,
			t: elapsed(),
			questions: requested.map((f) => ({
				question: [f.title, f.description].filter(Boolean).join(": "),
				options: f.kind === "select" ? f.options.map((o) => o.label) : [],
			})),
			content,
			fields,
			declined: budgetOnly,
			...(approval ? { reviewId: request.reviewId } : {}),
		});
		log(
			budgetOnly
				? "declined a budget question"
				: `answered: ${fields.map(describeAnswer).join(", ")}`
		);
		await client.answer(request.elicitationId, content, budgetOnly ? "decline" : "accept");
	}

	return {
		answers,
		reviews,
		async onUpdate(update: Update) {
			if (update.type === "review" && update.subtype === "request") await approveReview(update);
			else if (update.type === "elicitation" && update.subtype === "request") {
				await answerQuestion(update);
			}
		},
	};
}

const text = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
