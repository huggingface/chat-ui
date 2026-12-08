import { describe, expect, it } from "vitest";
import { ANSWER_MODEL, type Complete, type Completion } from "./answerer.ts";
import {
	APPROVE_REVIEW_BODY,
	describeAnswer,
	publishApproval,
	simulatedUser,
	type ReviewSubmitted,
	type Update,
	type UserClient,
} from "./simulatedUser.ts";

const SURE_B: Completion = {
	ok: true,
	content: "",
	top: [
		{ token: "B", logprob: 0 },
		{ token: " B", logprob: -15.9375 },
	],
	provider: "parasail",
};

const reviewCard: Update = {
	type: "review",
	subtype: "request",
	reviewId: "665f1c2e9b1d4a0012345678",
	toolUuid: "tool-1",
	title: "Support tickets",
	records: 12,
	questions: 1,
	mode: "review",
};

const publishCard = (options: string[]): Update => ({
	type: "elicitation",
	subtype: "request",
	toolUuid: "tool-1",
	request: {
		elicitationId: "pub-1",
		reviewId: "665f1c2e9b1d4a0012345678",
		fields: [
			{
				kind: "select",
				name: "publish",
				title: "Labels",
				description: 'Push the labels of review "Support tickets" to new private dataset me/t?',
				multiple: false,
				options: options.map((value) => ({ value, label: value })),
			},
		],
	},
});

const question: Update = {
	type: "elicitation",
	subtype: "request",
	toolUuid: "tool-0",
	request: {
		elicitationId: "ask-1",
		fields: [
			{
				kind: "select",
				name: "split",
				title: "How should I split the data?",
				multiple: false,
				options: [
					{ value: "none", label: "One train split" },
					{ value: "holdout", label: "Train and test" },
				],
			},
		],
	},
};

function harness(
	replies: Completion[] = [],
	submitted: ReviewSubmitted | Error = { ok: true, files: [{ name: "labels.jsonl" }] }
) {
	const calls: string[] = [];
	const bodies: Array<Record<string, unknown>> = [];
	const complete: Complete = async (body) => {
		bodies.push(body);
		return replies.shift() ?? { ok: false, error: "no reply left" };
	};
	const client: UserClient = {
		async answer(elicitationId, content, action) {
			calls.push(`answer ${elicitationId} ${action} ${JSON.stringify(content)}`);
		},
		async submitReview(reviewId) {
			calls.push(`submit ${reviewId}`);
			if (submitted instanceof Error) throw submitted;
			return submitted;
		},
		async parked() {
			calls.push("parked");
			return true;
		},
	};
	let now = 0;
	const user = simulatedUser({ brief: "Brief.", complete, client, elapsed: () => (now += 100) });
	return { user, calls, bodies };
}

describe("a request_review card", () => {
	it("is approved as it is once the turn has parked, and recorded as an auto approval", async () => {
		const { user, calls, bodies } = harness();
		await user.onUpdate(reviewCard);
		expect(calls).toEqual(["parked", "submit 665f1c2e9b1d4a0012345678"]);
		expect(bodies).toEqual([]);
		expect(user.answers).toEqual([]);
		expect(user.reviews).toEqual([
			{
				reviewId: "665f1c2e9b1d4a0012345678",
				toolUuid: "tool-1",
				t: 100,
				title: "Support tickets",
				records: 12,
				questions: 1,
				mode: "review",
				source: "auto",
				action: "approved",
				files: [{ name: "labels.jsonl" }],
			},
		]);
	});

	it("posts what the pane's mark all OK posts, with no note and no edits", () => {
		expect(APPROVE_REVIEW_BODY).toEqual({ approveRest: true, selection: { timezone: "UTC" } });
	});

	it("is submitted once when the stream replays it", async () => {
		const { user, calls } = harness();
		await user.onUpdate(reviewCard);
		await user.onUpdate(reviewCard);
		expect(calls.filter((c) => c.startsWith("submit"))).toHaveLength(1);
		expect(user.reviews).toHaveLength(1);
	});

	it("records a refused or thrown submission instead of ending the run", async () => {
		const refused = harness([], { ok: false, error: "HTTP 409: This review expired." });
		await refused.user.onUpdate(reviewCard);
		expect(refused.user.reviews[0]).toMatchObject({
			source: "auto",
			action: "failed",
			error: "HTTP 409: This review expired.",
		});

		const thrown = harness([], new Error("socket hang up"));
		await thrown.user.onUpdate(reviewCard);
		expect(thrown.user.reviews[0]).toMatchObject({
			action: "failed",
			error: "Error: socket hang up",
		});
	});
});

describe("the publish card after a review", () => {
	it("is answered with push without asking the answer model", async () => {
		const { user, calls, bodies } = harness();
		await user.onUpdate(reviewCard);
		await user.onUpdate(publishCard(["push", "pr", "skip"]));
		expect(bodies).toEqual([]);
		expect(calls.at(-1)).toBe('answer pub-1 accept {"publish":"push"}');
		expect(user.answers).toHaveLength(1);
		expect(user.answers[0]).toMatchObject({
			elicitationId: "pub-1",
			reviewId: "665f1c2e9b1d4a0012345678",
			content: { publish: "push" },
			fields: [{ name: "publish", value: "push", source: "auto" }],
			declined: false,
		});
	});

	it("pushes even when the card lists skip first, and opens a pull request when push is not offered", () => {
		const request = (options: string[]) =>
			publishCard(options).request as Parameters<typeof publishApproval>[0];
		expect(publishApproval(request(["skip", "push", "pr"]))?.value).toBe("push");
		expect(publishApproval(request(["pr", "skip"]))?.value).toBe("pr");
		expect(publishApproval(request(["skip"]))).toBeUndefined();
	});

	it("leaves a question that is not a review's publish card to the answer model", async () => {
		const plain = question.request as Parameters<typeof publishApproval>[0];
		expect(publishApproval(plain)).toBeUndefined();
		expect(publishApproval({ ...plain, reviewId: "665f1c2e9b1d4a0012345678" })).toBeUndefined();

		const { user, calls, bodies } = harness([SURE_B]);
		await user.onUpdate(question);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toMatchObject({ model: ANSWER_MODEL });
		expect(calls).toEqual(['answer ask-1 accept {"split":"holdout"}']);
		expect(user.answers[0].fields[0]).toMatchObject({
			source: "model",
			value: "holdout",
			provider: "parasail",
		});
		expect(user.answers[0].reviewId).toBeUndefined();
		expect(user.reviews).toEqual([]);
	});
});

describe("describeAnswer", () => {
	it("tells an auto approval from a model answer and a fallback", () => {
		expect(describeAnswer({ name: "publish", value: "push", source: "auto" })).toBe(
			'"push" (auto-approved)'
		);
		expect(describeAnswer({ name: "a", value: "x", source: "model", confidence: 0.914 })).toBe(
			'"x" (p 0.91)'
		);
		expect(
			describeAnswer({ name: "a", value: "x", source: "fallback", reason: "call failed" })
		).toBe('"x" (fallback, call failed)');
	});
});
