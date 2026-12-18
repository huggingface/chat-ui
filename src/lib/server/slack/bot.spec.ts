import { ObjectId } from "mongodb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collections, ready } from "$lib/server/database";
import {
	cleanupTestData,
	createTestUser,
	createTestConversation,
} from "$lib/server/api/__tests__/testHelpers";
import { MlSlackBot } from "./bot";
import { connectionKey } from "./connections";
import { skipSlackQuestion } from "./engine";
import { getOrCreateThread } from "./store";
import type { SlackThread } from "./types";
import { MessageUpdateStatus, MessageUpdateType } from "$lib/types/MessageUpdate";
import {
	ANSWER_ACTION,
	ANSWER_VIEW,
	RESUME_ACTION,
	STOP_ACTION,
	MODEL_ACTION,
	PICK_ACTION,
	SELECT_ACTION,
	SUBMIT_ACTION,
} from "./presentation";

type Handler = (args: Record<string, unknown>) => Promise<void>;
const mocks = vi.hoisted(() => ({
	handlers: new Map<string, Handler>(),
	users: vi.fn(),
	channels: vi.fn(),
	members: vi.fn(),
	replies: vi.fn(),
	post: vi.fn(),
	update: vi.fn(),
	delete: vi.fn().mockResolvedValue({}),
	ephemeral: vi.fn(),
	run: vi.fn(),
	react: vi.fn(),
	unreact: vi.fn(),
	upload: vi.fn(),
	open: vi.fn(),
	kickQueuedTurn: vi.fn(),
	sideQuestion: vi.fn(),
	views: vi.fn(),
	tokens: [] as string[],
	modelIds: [] as string[],
	authorize: undefined as
		| ((source: { teamId?: string }, body?: { type?: string }) => Promise<{ botToken?: string }>)
		| undefined,
}));
vi.mock("$lib/server/mlSideQuestion", () => ({
	answerSideQuestion: mocks.sideQuestion,
	SIDE_QUESTION_MAX_CHARS: 4000,
}));
vi.mock("$lib/server/mlAssistantModels", async (original) => ({
	...(await original<typeof import("$lib/server/mlAssistantModels")>()),
	mlAssistantModelIds: () => mocks.modelIds,
}));
vi.mock("./identity", async (importOriginal) => {
	const original = await importOriginal<typeof import("./identity")>();
	const slackLocals = (user: unknown) => ({ user, sessionId: "slack-ml:T123", token: "hf-test" });
	return {
		...original,
		slackLocals,
		// Legacy threads use the stub; personal threads keep resolving their pinned owner.
		threadLocals: (
			thread: Parameters<typeof original.threadLocals>[0],
			user: Parameters<typeof original.threadLocals>[1]
		) => (thread.hfUserId ? original.threadLocals(thread, user) : slackLocals(user)),
	};
});
vi.mock("$lib/server/queuedInputs/drain", () => ({ kickQueuedTurn: mocks.kickQueuedTurn }));
vi.mock("$lib/server/config", async (original) => {
	const m = await original<typeof import("$lib/server/config")>();
	return {
		...m,
		config: new Proxy(m.config, {
			get(target, key) {
				if (key === "PUBLIC_ORIGIN") return "https://huggingface.co";
				return Reflect.get(target, key);
			},
		}),
	};
});
// Every workspace's client shares these stubs; the home bot is UBOT in T123.
vi.mock("@slack/web-api", () => ({
	WebClient: class {
		constructor(token: string) {
			mocks.tokens.push(token);
		}
		auth = { test: async () => ({ team_id: "T123", user_id: "UBOT", bot_id: "BBOT" }) };
		bots = { info: async () => ({ bot: { app_id: "AAPP" } }) };
		users = { info: mocks.users };
		files = { uploadV2: mocks.upload };
		reactions = { add: mocks.react, remove: mocks.unreact };
		conversations = {
			info: mocks.channels,
			members: mocks.members,
			replies: mocks.replies,
			open: mocks.open,
		};
		chat = {
			postMessage: mocks.post,
			postEphemeral: mocks.ephemeral,
			update: mocks.update,
			delete: mocks.delete,
		};
		views = { open: mocks.views };
	},
}));
vi.mock("@slack/bolt", () => ({
	App: class {
		constructor(options: { authorize: typeof mocks.authorize }) {
			mocks.authorize = options.authorize;
		}
		async start() {}
		async stop() {}
		event(name: string, handler: Handler) {
			mocks.handlers.set(`event:${name}`, handler);
		}
		action(id: string, handler: Handler) {
			mocks.handlers.set(id, handler);
		}
		view(id: string, handler: Handler) {
			mocks.handlers.set(id, handler);
		}
		error() {}
	},
}));
vi.mock("./engine", () => ({
	ensureConversation: vi.fn(),
	runSlackTurn: mocks.run,
	stopSlackTurn: vi.fn(),
	skipSlackQuestion: vi.fn().mockResolvedValue(false),
}));
const settings = {
	teamId: "T123",
	botToken: "xoxb-test",
	appToken: "xapp-test",
	hfToken: "hf-test",
	budgetUsd: 0,
	allowedChannels: [],
};

beforeEach(async () => {
	await ready;
	vi.clearAllMocks();
	mocks.handlers.clear();
	mocks.tokens.length = 0;
	mocks.modelIds = [];
	mocks.users.mockImplementation(async ({ user }: { user: string }) => ({
		user: { id: user, team_id: "T123" },
	}));
	mocks.ephemeral.mockResolvedValue({ ok: true });
	mocks.react.mockResolvedValue({ ok: true });
	mocks.unreact.mockResolvedValue({ ok: true });
	mocks.post.mockImplementation(async () => ({ ts: crypto.randomUUID() }));
	mocks.channels.mockResolvedValue({ channel: { is_ext_shared: false } });
	mocks.replies.mockResolvedValue({ messages: [] });
});
afterEach(async () => {
	vi.unstubAllGlobals();
	await cleanupTestData();
});

describe("Slack transport authorization", () => {
	it("lets another workspace member upload the trace only to its original channel thread", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
			"T123",
			"TRACE"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		await createTestConversation(locals, { _id: thread.conversationId });
		const handler = mocks.handlers.get("ml_intern_trace");
		if (!handler) throw Error("No handler");
		const args = {
			ack: vi.fn(),
			body: { user: { id: "OTHER" }, team: { id: "T123" }, channel: { id: "C123" } },
			action: { value: thread._id },
		};
		await handler(args);
		expect(mocks.upload).toHaveBeenCalledWith(
			expect.objectContaining({
				channel_id: "C123",
				thread_ts: "100.0",
				filename: `ml-intern-${thread.conversationId}.jsonl`,
			})
		);
		mocks.upload.mockClear();
		await handler({ ...args, body: { ...args.body, channel: { id: "C999" } } });
		await handler({ ...args, body: { ...args.body, team: { id: "T999" } } });
		mocks.users.mockResolvedValue({ user: { team_id: "T123", is_restricted: true } });
		await handler({ ...args, body: { ...args.body, user: { id: "GUEST" } } });
		mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
		await handler(args);
		expect(mocks.upload).not.toHaveBeenCalled();
	});
	it("keeps DM traces private to the owner", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "D123", user: "OWNER", text: "Start", ts: "100.0" },
			"T123",
			"DMTRACE"
		);
		const thread = await collections.slackThreads.findOne({});
		const handler = mocks.handlers.get("ml_intern_trace");
		if (!thread || !handler) throw Error("Missing setup");
		await handler({
			ack: vi.fn(),
			body: { user: { id: "OTHER" }, team: { id: "T123" }, channel: { id: "D123" } },
			action: { value: thread._id },
		});
		expect(mocks.upload).not.toHaveBeenCalled();
	});
	it("applies an inline grant only for the owner from a stored option, then shares it once", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" },
			"T123",
			"INLINE"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		await createTestConversation(locals, {
			_id: thread.conversationId,
			mlAssistant: true,
			mlBudget: { totalMicroUsd: 0, spentMicroUsd: 0, reservations: [] },
		});
		const elicitationId = crypto.randomUUID();
		const now = new Date();
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			elicitationId,
			status: "pending",
			createdAt: now,
			updatedAt: now,
			pending: { kind: "ask", messageId: "m1", toolCallId: "c1", toolUuid: "u1" },
			request: {
				elicitationId,
				server: "",
				source: "assistant",
				mode: "form",
				message: "Budget?",
				fields: [
					{
						kind: "select",
						name: "q1",
						required: true,
						multiple: false,
						options: [{ value: "five", label: "Run", setBudgetUsd: 5 }],
					},
				],
			},
		});
		const handler = mocks.handlers.get(`${PICK_ACTION}0`);
		if (!handler) throw Error("Missing handler");
		const action = {
			value: JSON.stringify({
				threadId: thread._id,
				elicitationId,
				optionIndex: 0,
				setBudgetUsd: 999,
			}),
		};
		await handler({ ack: vi.fn(), body: { user: { id: "OTHER" }, team: { id: "T123" } }, action });
		expect(
			(await collections.conversations.findOne({ _id: thread.conversationId }))?.mlBudget
				?.totalMicroUsd
		).toBe(0);
		await handler({ ack: vi.fn(), body: { user: { id: "OWNER" }, team: { id: "T123" } }, action });
		expect(
			(await collections.conversations.findOne({ _id: thread.conversationId }))?.mlBudget
				?.totalMicroUsd
		).toBe(5000000);
		expect((await collections.mcpElicitations.findOne({ elicitationId }))?.slackShareAnswer).toBe(
			true
		);
		// Suppress execution: this test verifies the transport's durable answer delivery.
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		mocks.post.mockResolvedValue({ ts: "101.0" });
		await bot.tick();
		await bot.tick();
		const summaries = mocks.post.mock.calls.filter(([v]) =>
			v.text.startsWith("Questions answered")
		);
		expect(summaries).toHaveLength(1);
		expect(JSON.stringify(summaries[0][0].blocks)).toContain("✅ Set budget to $5.00");
	});

	it("collects owner-only choices without spending, rejects stale submissions, and submits together", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
			"T123",
			"MULTI"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		await createTestConversation(locals, {
			_id: thread.conversationId,
			mlAssistant: true,
			mlBudget: { totalMicroUsd: 0, spentMicroUsd: 0, reservations: [] },
		});
		const elicitationId = crypto.randomUUID();
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			elicitationId,
			status: "pending",
			createdAt: new Date(),
			updatedAt: new Date(),
			pending: { kind: "ask", messageId: "m1", toolCallId: "c1", toolUuid: "u1" },
			request: {
				elicitationId,
				server: "",
				source: "assistant",
				mode: "form",
				message: "Choose",
				fields: [
					{
						kind: "select",
						name: "budget",
						required: true,
						multiple: false,
						options: [
							{ value: "five", label: "Five", setBudgetUsd: 5 },
							{ value: "zero", label: "Zero", setBudgetUsd: 0 },
						],
					},
					{
						kind: "select",
						name: "input",
						required: true,
						multiple: false,
						options: [
							{ value: "text", label: "Text" },
							{ value: "image", label: "Image" },
						],
					},
				],
			},
		});
		const select = async (f: number, i: number, user = "OWNER") => {
			const handler = mocks.handlers.get(`${SELECT_ACTION}${f}_${i}`);
			if (!handler) throw Error("Missing select");
			await handler({
				ack: vi.fn(),
				body: { user: { id: user }, team: { id: "T123" } },
				action: {
					value: JSON.stringify({
						threadId: thread._id,
						elicitationId,
						fieldIndex: f,
						optionIndex: i,
					}),
				},
			});
		};
		const submit = async (revision: number, user = "OWNER") => {
			const handler = mocks.handlers.get(SUBMIT_ACTION);
			if (!handler) throw Error("Missing submit");
			await handler({
				ack: vi.fn(),
				body: { user: { id: user }, team: { id: "T123" } },
				action: { value: JSON.stringify({ threadId: thread._id, elicitationId, revision }) },
			});
		};
		await select(0, 0, "OTHER");
		expect(
			(await collections.mcpElicitations.findOne({ elicitationId }))?.slackChoices
		).toBeUndefined();
		await select(0, 0);
		await submit(1);
		expect((await collections.mcpElicitations.findOne({ elicitationId }))?.status).toBe("pending");
		await select(1, 0);
		await submit(2, "OTHER");
		await select(1, 1);
		await submit(2);
		expect(
			(await collections.conversations.findOne({ _id: thread.conversationId }))?.mlBudget
				?.totalMicroUsd
		).toBe(0);
		await submit(3);
		const q = await collections.mcpElicitations.findOne({ elicitationId });
		expect(q?.content).toEqual({ budget: "five", input: "image" });
		expect(q?.status).toBe("resolved");
		expect(
			(await collections.conversations.findOne({ _id: thread.conversationId }))?.mlBudget
				?.totalMicroUsd
		).toBe(5000000);
	});

	it("refreshes selections immediately and posts continuation below immutable questions and answers", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Ask", ts: "100.0" },
			"T123",
			"RENDER"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID(),
			generationId = crypto.randomUUID(),
			elicitationId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [
				{
					id: messageId,
					generationId,
					from: "assistant",
					content: "Questions",
					createdAt: new Date(),
				},
			],
		});
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			messageId,
			producerId: generationId,
			status: "awaiting_input",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			generationId,
			elicitationId,
			status: "pending",
			createdAt: new Date(),
			updatedAt: new Date(),
			pending: { kind: "ask", messageId, toolCallId: "c", toolUuid: "u" },
			request: {
				elicitationId,
				source: "assistant",
				server: "",
				mode: "form",
				message: "Questions",
				fields: [0, 1].map((i) => ({
					kind: "select" as const,
					name: `q${i}`,
					required: true,
					multiple: false,
					options: [
						{ value: "a", label: "Alpha" },
						{ value: "b", label: "Beta" },
					],
				})),
			},
		});
		let posted = 100;
		mocks.post.mockImplementation(async () => ({ ts: `${posted++}.0` }));
		const select = async (index: number) => {
			const handler = mocks.handlers.get(`${SELECT_ACTION}0_${index}`);
			if (!handler) throw Error("No select");
			await handler({
				ack: vi.fn(),
				body: { user: { id: "OWNER" }, team: { id: "T123" } },
				action: {
					value: JSON.stringify({
						threadId: thread._id,
						elicitationId,
						fieldIndex: 0,
						optionIndex: index,
					}),
				},
			});
		};
		await bot["render"](thread);
		await select(0);
		expect(mocks.update).toHaveBeenCalledWith(
			expect.objectContaining({ ts: "102.0", blocks: expect.any(Array) })
		);
		expect(JSON.stringify(mocks.update.mock.calls.at(-1))).toContain("✓ A. Alpha");
		await select(1);
		expect(JSON.stringify(mocks.update.mock.calls.at(-1))).toContain("✓ B. Beta");
		// Simulate the harness resolving and resuming in the same assistant message.
		expect(mocks.post.mock.calls[0][0].text).toContain("💻 Jobs");
		expect(mocks.post.mock.calls[1][0].text).toContain("Run updates");
		expect(mocks.post.mock.calls[1][0].text).toContain("Questions");
		expect(
			mocks.post.mock.calls[2][0].blocks.some((b: { type: string }) => b.type === "actions")
		).toBe(true);
		mocks.post.mockClear();
		await collections.mcpElicitations.updateOne(
			{ elicitationId },
			{
				$set: {
					status: "resolved",
					action: "accept",
					resolution: "user",
					slackShareAnswer: true,
					content: { q0: "b", q1: "a" },
				},
			}
		);
		await collections.conversations.updateOne(
			{ _id: thread.conversationId },
			{
				$set: {
					"messages.0.generationId": crypto.randomUUID(),
					"messages.0.content": "Questions",
				},
			}
		);

		await bot["render"](thread);
		expect(mocks.post.mock.calls.some(([v]) => v.text.includes("Answers from"))).toBe(false);
		expect(mocks.post).not.toHaveBeenCalled();
		expect(mocks.post.mock.calls.some(([v]) => v.text.includes("Run updates"))).toBe(false);
		await collections.conversations.updateOne(
			{ _id: thread.conversationId },
			{ $set: { "messages.0.content": "Questions\n\nHere is the follow-up response" } }
		);
		await bot["render"](thread);
		expect(mocks.post.mock.calls[0][0].text).toContain("Here is the follow-up response");
		expect(mocks.post.mock.calls[0][0].text).not.toContain("Questions");
		await collections.turnStates.updateOne({ messageId }, { $set: { status: "done" } });
		await bot["render"](thread);
		expect(mocks.post.mock.calls[1][0].text).toContain("Here is the follow-up response");
		expect(mocks.post.mock.calls[1][0].text).not.toContain("Questions");
		expect(
			mocks.update.mock.calls.some(([v]) => v.ts === "102.0" && v.text.includes("follow-up"))
		).toBe(false);
		expect(
			mocks.update.mock.calls
				.filter(([v]) => v.text.includes("💻 Jobs"))
				.every(([v]) => v.ts === "100.0")
		).toBe(true);
		expect(
			mocks.update.mock.calls.some(([v]) => v.ts === "100.0" && v.text.includes("Finished"))
		).toBe(true);
		const frozen = mocks.update.mock.calls.find(([v]) => v.text.startsWith("Questions answered"));
		expect(JSON.stringify(frozen?.[0].blocks)).toContain("✅ Beta");
		expect(JSON.stringify(frozen?.[0].blocks)).toContain("✅ Alpha");
		expect(frozen?.[0].blocks.at(-1)).toEqual({ type: "divider" });
		expect(frozen?.[0].blocks.some((b: { type: string }) => b.type === "actions")).toBe(false);
		await collections.slackThreads.updateOne({ _id: thread._id }, { $set: { watching: true } });
		await bot.tick();
		expect(mocks.post).toHaveBeenCalledTimes(2);
	});
	it("creates a new status for a follow-up invocation and keeps earlier status unchanged", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "First", ts: "100.0" },
			"T123",
			"STATUS1"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const first = { id: crypto.randomUUID(), from: "assistant" as const, content: "First result" };
		await createTestConversation(locals, { _id: thread.conversationId, messages: [first] });
		mocks.post.mockResolvedValueOnce({ ts: "101.0" }).mockResolvedValueOnce({ ts: "201.0" });
		await bot["publishSessionStatus"](thread, "✅ Finished", []);
		const second = { ...first, id: crypto.randomUUID(), content: "Second result" };
		await collections.conversations.updateOne(
			{ _id: thread.conversationId },
			{ $push: { messages: second } }
		);
		await bot["publishSessionStatus"](thread, "🕐 Working for 0s", []);
		// A resumed generation keeps the same assistant message and updates its own card.
		await bot["publishSessionStatus"](thread, "🕑 Running for 10s", []);
		expect(mocks.post).toHaveBeenCalledTimes(2);
		expect(mocks.update).toHaveBeenCalledTimes(1);
		expect(mocks.update.mock.calls[0][0].ts).toBe("201.0");
		expect(await collections.slackDeliveries.countDocuments({ threadId: thread._id })).toBe(2);
	});

	it("lists this turn's plan on the status card and bolds the running step only while working", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Plan it", ts: "100.0" },
			"T123",
			"PLAN1"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const startedAt = new Date();
		const turn = { id: crypto.randomUUID(), from: "assistant" as const, content: "" };
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [{ ...turn, createdAt: startedAt }],
		});
		const setPlan = (statuses: string[], updatedAt = new Date(startedAt.getTime() + 1000)) =>
			collections.conversations.updateOne({ _id: thread.conversationId }, {
				$set: {
					plan: {
						goal: "Compare",
						steps: ["Verify GGUF files", "Write Space files", "Deploy"].map((step, i) => ({
							step,
							status: statuses[i],
						})),
						version: 1,
						updatedAt,
					},
				},
			} as never);
		const card = () => {
			const [v] = [...mocks.post.mock.calls, ...mocks.update.mock.calls].at(-1) ?? [];
			return v.blocks[0].text.text as string;
		};

		await setPlan(["completed", "skipped", "in_progress"], new Date(startedAt.getTime() - 1000));
		await bot["publishSessionStatus"](thread, "⏳ _working..._ · 0s", [], true);
		expect(card()).toBe(
			"⏳ _working..._ · 0s\n💻 Jobs $0.00 spent · $0.00 reserved · $0.00 budget"
		);

		await setPlan(["completed", "skipped", "in_progress"]);
		await bot["publishSessionStatus"](thread, "⏳ _working..._ · 10s", [], true);
		expect(card()).toBe(
			"⏳ _working..._ · 10s\n\n1. Verify GGUF files\n2. ~Write Space files~\n3. *Deploy*\n\n💻 Jobs $0.00 spent · $0.00 reserved · $0.00 budget"
		);

		await bot["publishSessionStatus"](thread, "⏹️ Stopped", []);
		expect(card()).toContain("\n3. Deploy\n");

		await setPlan(["completed", "completed", "completed"]);
		await bot["publishSessionStatus"](thread, "✅ Finished · 20s", []);
		expect(card()).not.toContain("*Deploy*");
		expect(card()).toContain("1. Verify GGUF files\n2. Write Space files\n3. Deploy");

		await collections.conversations.updateOne({ _id: thread.conversationId }, {
			$set: {
				plan: {
					goal: "Long",
					steps: Array.from({ length: 20 }, (_, i) => ({
						step: `${"x".repeat(199)}${i}`,
						status: i === 0 ? "in_progress" : "pending",
					})),
					version: 2,
					updatedAt: new Date(startedAt.getTime() + 2000),
				},
			},
		} as never);
		await bot["publishSessionStatus"](thread, "⏳ _working..._ · 30s", [], true);
		expect(card().length).toBeLessThanOrEqual(3000);
		expect(card()).toContain(`1. *${"x".repeat(99)}…*\n`);
	});

	it("swaps 👀 for ✅ once the turn finishes and only tags people who asked the bot", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Train", ts: "100.0" },
			"T123",
			"FINISH"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID(),
			generationId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [
				{
					id: messageId,
					generationId,
					from: "assistant",
					content: "Done, <@OWNER>! cc <@STRANGER>",
					createdAt: new Date(),
				},
			],
		});
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			messageId,
			producerId: generationId,
			status: "done",
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		// the request is still being dispatched, so its 👀 stays
		await bot["render"](thread);
		expect(mocks.unreact).not.toHaveBeenCalled();
		const result = JSON.stringify(mocks.post.mock.calls.at(-1)?.[0].blocks);
		expect(result).toContain("Done, <@OWNER>!");
		expect(result).toContain("cc &lt;@STRANGER&gt;");

		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		await bot["render"](thread);
		await bot["render"](thread);
		expect(mocks.unreact).toHaveBeenCalledTimes(1);
		expect(mocks.unreact).toHaveBeenCalledWith({
			channel: "C123",
			timestamp: "100.0",
			name: "eyes",
		});
		expect(mocks.react).toHaveBeenLastCalledWith({
			channel: "C123",
			timestamp: "100.0",
			name: "white_check_mark",
		});
	});

	it("shows an open review as a link to the web, never the question modal", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Sample it", ts: "100.0" },
			"T123",
			"REVIEW"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID(),
			generationId = crypto.randomUUID(),
			elicitationId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [
				{ id: messageId, generationId, from: "assistant", content: "", createdAt: new Date() },
			],
		});
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			messageId,
			producerId: generationId,
			status: "awaiting_input",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await collections.mcpElicitations.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			generationId,
			elicitationId,
			status: "pending",
			createdAt: new Date(),
			updatedAt: new Date(),
			pending: {
				kind: "review",
				reviewId: new ObjectId().toString(),
				messageId,
				toolCallId: "c",
				toolUuid: "u",
			},
			request: { elicitationId, source: "assistant", server: "", mode: "form", message: "Rows" },
		});

		await bot["render"](thread);

		const posted = JSON.stringify(mocks.post.mock.calls);
		expect(posted).toMatch(
			new RegExp(`Review waiting, open it on the web: \\S*/conversation/${thread.conversationId}`)
		);
		expect(posted).toContain("Waiting for your review");
		expect(posted).not.toContain(ANSWER_ACTION);
		expect(posted).not.toContain("Answer questions");

		const handler = mocks.handlers.get(ANSWER_ACTION);
		if (!handler) throw Error("No answer handler");
		await handler({
			ack: vi.fn(),
			body: { user: { id: "OWNER" }, team: { id: "T123" }, trigger_id: "trigger" },
			action: { value: JSON.stringify({ threadId: thread._id, elicitationId }) },
		});
		expect(mocks.views).not.toHaveBeenCalled();
		expect(mocks.ephemeral.mock.lastCall?.[0].text).toContain("Reviews are submitted on the web");
		expect(await collections.mcpElicitations.findOne({ elicitationId })).toMatchObject({
			status: "pending",
		});
	});

	it("only lets the owner replace a pending question with a new request", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
			"T123",
			"start"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [{ id: messageId, from: "assistant", content: "Question" }],
		});
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			messageId,
			producerId: crypto.randomUUID(),
			status: "awaiting_input",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await bot.receive(
			{ channel: "C123", user: "OTHER", text: "New", ts: "101.0", thread_ts: "100.0" },
			"T123",
			"other"
		);
		await bot["dispatch"](thread);
		expect(skipSlackQuestion).not.toHaveBeenCalled();
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.ephemeral.mock.lastCall?.[0].thread_ts).toBe("100.0");
		vi.mocked(skipSlackQuestion).mockResolvedValueOnce(true);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Move on", ts: "102.0", thread_ts: "100.0" },
			"T123",
			"owner"
		);
		await bot["dispatch"](thread);
		expect(skipSlackQuestion).toHaveBeenCalledTimes(1);
		expect(mocks.run).toHaveBeenCalledTimes(1);
		expect(mocks.run.mock.lastCall?.[2].text).toContain("Move on");
	});

	it("queues the owner's message into a running turn and still refuses everyone else", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
			"T123",
			"start"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [{ id: messageId, from: "assistant", content: "Working" }],
		});
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId: crypto.randomUUID(),
			conversationId: thread.conversationId,
			messageId,
			status: "running",
			startedAt: new Date(),
			lastHeartbeatAt: new Date(),
		} as never);

		await bot.receive(
			{ channel: "C123", user: "OTHER", text: "Me too", ts: "101.0", thread_ts: "100.0" },
			"T123",
			"other"
		);
		await bot["dispatch"](thread);
		expect(mocks.ephemeral.mock.lastCall?.[0].text).toContain("still working");

		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Use the 7B model", ts: "102.0", thread_ts: "100.0" },
			"T123",
			"owner"
		);
		await bot["dispatch"](thread);

		expect(mocks.run).not.toHaveBeenCalled();
		const queued = await collections.queuedInputs
			.find({ conversationId: thread.conversationId })
			.toArray();
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ status: "queued", source: "slack", userId: user._id });
		expect(queued[0].text).toContain("Use the 7B model");
		expect(mocks.kickQueuedTurn).toHaveBeenCalledWith(thread.conversationId);
		expect(mocks.ephemeral.mock.lastCall?.[0].text).toMatch(/^Queued/);
		const after = await collections.slackThreads.findOne({ _id: thread._id });
		expect(after?.contextThroughTs).toBe("102.0");
		await collections.queuedInputs.deleteMany({ conversationId: thread.conversationId });
		await collections.generations.deleteMany({ conversationId: thread.conversationId });
	});

	it("steers a running turn with the owner's unmentioned thread replies and shows working status", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "<@UBOT> Start", ts: "100.0" },
			"T123",
			"start"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [{ id: messageId, from: "assistant", content: "Working" }],
		});
		await collections.generations.insertOne({
			_id: new ObjectId(),
			generationId: crypto.randomUUID(),
			conversationId: thread.conversationId,
			messageId,
			status: "running",
			startedAt: new Date(),
			lastHeartbeatAt: new Date(),
		} as never);
		await collections.turnStates.insertOne({
			_id: new ObjectId(),
			conversationId: thread.conversationId,
			messageId,
			producerId: crypto.randomUUID(),
			status: "running",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const onMessage = mocks.handlers.get("event:message");
		if (!onMessage) throw Error("No message handler");
		const message = (event: Record<string, string>, id: string) =>
			onMessage({
				event: { channel: "C123", channel_type: "channel", ...event },
				body: { team_id: "T123", event_id: id },
			});

		// Ignored: another participant, a top-level message, another thread, and a mention
		// (app_mention delivers that one).
		await message({ user: "OTHER", text: "Me too", ts: "101.0", thread_ts: "100.0" }, "e1");
		await message({ user: "OWNER", text: "Unrelated", ts: "102.0" }, "e2");
		await message({ user: "OWNER", text: "Elsewhere", ts: "103.0", thread_ts: "90.0" }, "e3");
		await message(
			{ user: "OWNER", text: "<@UBOT> mentioned", ts: "104.0", thread_ts: "100.0" },
			"e4"
		);
		expect(await collections.slackInputs.countDocuments({ status: "queued" })).toBe(0);

		await message(
			{ user: "OWNER", text: "Use the 7B model", ts: "105.0", thread_ts: "100.0" },
			"e5"
		);
		bot["active"].set(thread._id, new Promise<void>(() => {}));
		await bot.tick();
		bot["active"].delete(thread._id);
		expect(mocks.run).not.toHaveBeenCalled();
		const queued = await collections.queuedInputs
			.find({ conversationId: thread.conversationId })
			.toArray();
		expect(queued).toHaveLength(1);
		expect(queued[0].text).toContain("Use the 7B model");
		expect(mocks.kickQueuedTurn).toHaveBeenCalledWith(thread.conversationId);

		const card = mocks.post.mock.calls.find(([v]) => v.text.includes("💻 Jobs"));
		expect(JSON.stringify(card?.[0].blocks)).toMatch(/⏳ _working\.\.\._ · \d+s/);
		await collections.queuedInputs.deleteMany({ conversationId: thread.conversationId });
		await collections.generations.deleteMany({ conversationId: thread.conversationId });
		await collections.turnStates.deleteMany({ conversationId: thread.conversationId });
	});

	it("starts the next turn from the owner's unmentioned reply once the run is idle", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "<@UBOT> Start", ts: "100.0" },
			"T123",
			"start"
		);
		await collections.slackInputs.updateMany({}, { $set: { status: "done" } });
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const onMessage = mocks.handlers.get("event:message");
		if (!onMessage) throw Error("No message handler");
		await onMessage({
			event: {
				channel: "C123",
				channel_type: "channel",
				user: "OWNER",
				text: "Now evaluate it",
				ts: "101.0",
				thread_ts: "100.0",
			},
			body: { team_id: "T123", event_id: "idle" },
		});
		// A finishing/starting stream must retain ownership even without a live turn row.
		bot["active"].set(thread._id, new Promise<void>(() => {}));
		await bot.tick();
		expect(mocks.run).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({ status: "queued" })).toBe(1);
		bot["active"].delete(thread._id);
		await bot["dispatch"](thread);
		expect(mocks.run).toHaveBeenCalledTimes(1);
		expect(mocks.run.mock.lastCall?.[2].text).toContain("Now evaluate it");
	});

	it("tells the owner privately instead of sending a reply that opens by tagging someone else", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "<@UBOT> Start", ts: "100.0" },
			"T123",
			"start"
		);
		const onMessage = mocks.handlers.get("event:message");
		if (!onMessage) throw Error("No message handler");
		const reply = (text: string, ts: string) =>
			onMessage({
				event: {
					channel: "C123",
					channel_type: "channel",
					user: "OWNER",
					text,
					ts,
					thread_ts: "100.0",
				},
				body: { team_id: "T123", event_id: ts },
			});
		await reply("<@UALICE> what do you think?", "101.0");
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({
				user: "OWNER",
				thread_ts: "100.0",
				text: "Tagging a person or group at the beginning of a message means your message will not be sent to ML Intern.",
			})
		);
		await reply("<!subteam^S123|@ml-team> thoughts on this loss curve?", "101.1");
		await reply("<!here> anyone around?", "101.2");
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
		await bot.receive(
			{
				channel: "C123",
				user: "OWNER",
				text: "<@UALICE> <@UBOT> compare",
				ts: "102.0",
				thread_ts: "100.0",
			},
			"T123",
			"both"
		);
		await reply("Ask <@UALICE> later", "103.0");
		expect(await collections.slackInputs.countDocuments({})).toBe(3);
	});

	it("sends a DM that opens by tagging someone else, since only the bot reads it", async () => {
		const { user } = await createTestUser();
		new MlSlackBot(settings, user);
		const onMessage = mocks.handlers.get("event:message");
		if (!onMessage) throw Error("No message handler");
		await onMessage({
			event: {
				channel: "D123",
				channel_type: "im",
				user: "OWNER",
				text: "<@UALICE>'s run OOMed, retry it with batch size 8",
				ts: "100.0",
			},
			body: { team_id: "T123", event_id: "dm" },
		});
		expect(mocks.ephemeral).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
	});

	it("acknowledges a received request before generation and deduplicates Slack retries", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		const event = { channel: "C123", user: "OWNER", text: "Research this", ts: "100.0" };
		await bot.receive(event, "T123", "ACK1");
		await bot.receive(event, "T123", "ACK1");
		expect(mocks.react).toHaveBeenCalledTimes(1);
		expect(mocks.react).toHaveBeenCalledWith({ channel: "C123", timestamp: "100.0", name: "eyes" });
		expect(mocks.ephemeral).not.toHaveBeenCalled();
		expect(mocks.run).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({ status: "queued" })).toBe(1);
	});

	it("reacts to the invoking reply and keeps requests queued if Slack reactions fail", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		mocks.react.mockRejectedValueOnce(new Error("missing_scope"));
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Hello", ts: "101.0", thread_ts: "100.0" },
			"T123",
			"REACT"
		);
		expect(mocks.react).toHaveBeenCalledWith({ channel: "C123", timestamp: "101.0", name: "eyes" });
		expect(await collections.slackInputs.countDocuments({ status: "queued" })).toBe(1);
		expect(mocks.ephemeral).not.toHaveBeenCalled();
		expect(mocks.run).not.toHaveBeenCalled();
	});
	it("runs different users' threads concurrently without sharing prompts or conversations", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.run.mockImplementation(() => held);
		await bot.receive(
			{ channel: "C123", user: "ALICE", text: "ALPHA private context", ts: "100.0" },
			"T123",
			"E1"
		);
		await bot.receive(
			{ channel: "C123", user: "BOB", text: "BETA private context", ts: "200.0" },
			"T123",
			"E2"
		);
		try {
			await bot.tick();
			await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(2));
			const calls = mocks.run.mock.calls;
			expect(calls[0][0].conversationId.toString()).not.toBe(calls[1][0].conversationId.toString());
			for (const [thread, , input] of calls) {
				expect(input.text).toContain(thread.owner === "ALICE" ? "ALPHA" : "BETA");
				expect(input.text).not.toContain(thread.owner === "ALICE" ? "BETA" : "ALPHA");
			}
		} finally {
			release?.();
		}
		await vi.waitFor(async () =>
			expect(await collections.slackInputs.countDocuments({ status: "done" })).toBe(2)
		);
	});
	it("retains public updates across new output, retries and bot restarts without leaking reasoning", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Train", ts: "100.0" },
			"T123",
			"UPDATES"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		mocks.post.mockResolvedValue({ ts: "201.0" });
		const first = "Trackio: https://example.com/metrics\n\nValidation accuracy: 98%.";
		await bot["publishPublicUpdates"](
			thread,
			"updates-test",
			"message",
			`<think>secret</think>${first}`
		);
		expect(mocks.post).toHaveBeenCalledTimes(1);
		const restarted = new MlSlackBot(settings, user);
		await restarted["publishPublicUpdates"](
			thread,
			"updates-test",
			"message",
			`${first}\n\nUploading weights.`
		);
		expect(mocks.update.mock.lastCall?.[0].text).toContain(first);
		expect(mocks.update.mock.lastCall?.[0].text).toContain("Uploading weights.");
		await restarted["publishPublicUpdates"](
			thread,
			"updates-test",
			"message",
			"Deployment ready.<think>private"
		);
		const text = mocks.update.mock.lastCall?.[0].text;
		expect(text).toContain(first);
		expect(text).toContain("Uploading weights.");
		expect(text).toContain("Deployment ready.");
		expect(text).not.toMatch(/secret|private/);
		await restarted["publishPublicUpdates"](
			thread,
			"updates-test",
			"message",
			"Deployment ready.<think>private"
		);
		expect(mocks.update).toHaveBeenCalledTimes(2);
		expect(mocks.post).toHaveBeenCalledTimes(1);
	});

	it("posts the private stop confirmation inside the stopped thread", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive({ channel: "C123", user: "OWNER", text: "Run", ts: "100.0" }, "T123", "STOP");
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		const messageId = crypto.randomUUID(),
			generationId = crypto.randomUUID();
		await createTestConversation(locals, {
			_id: thread.conversationId,
			messages: [{ id: messageId, generationId, from: "assistant", content: "Working" }],
		});
		const handler = mocks.handlers.get(STOP_ACTION);
		if (!handler) throw Error("No handler");
		await handler({
			ack: vi.fn(),
			body: { user: { id: "OWNER" }, team: { id: "T123" } },
			action: { value: JSON.stringify({ threadId: thread._id, messageId, generationId }) },
		});
		expect(mocks.ephemeral).toHaveBeenCalledWith({
			channel: "C123",
			user: "OWNER",
			thread_ts: "100.0",
			text: expect.stringContaining("Stopped the assistant."),
		});
	});

	it("refuses a stale Resume button rather than replaying a newer completed turn", async () => {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive({ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" }, "T123", "E1");
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw new Error("No thread");
		const latest = {
			id: crypto.randomUUID(),
			generationId: crypto.randomUUID(),
			from: "assistant" as const,
			content: "Completed successfully",
		};
		await createTestConversation(locals, { _id: thread.conversationId, messages: [latest] });
		const handler = mocks.handlers.get(RESUME_ACTION);
		if (!handler) throw new Error("No handler");
		await handler({
			ack: vi.fn(),
			body: { user: { id: "OWNER" }, team: { id: "T123" } },
			action: {
				value: JSON.stringify({
					threadId: thread._id,
					messageId: crypto.randomUUID(),
					generationId: crypto.randomUUID(),
				}),
			},
		});
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
	});

	it("accepts one durable request for redelivered mentions and preserves the original invoker", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		const event = {
			channel: "C123",
			user: "U123",
			text: "Build the model discussed here",
			ts: "100.1",
			thread_ts: "100.0",
		};
		await bot.receive(event, "T123", "E1");
		await bot.receive(event, "T123", "E1");
		await bot.receive({ ...event, user: "U999", ts: "100.2" }, "T123", "E2");
		expect(await collections.slackInputs.countDocuments({})).toBe(2);
		expect(await collections.slackThreads.countDocuments({})).toBe(1);
		expect((await collections.slackThreads.findOne({}))?.owner).toBe("U123");
		expect(mocks.react).toHaveBeenCalledTimes(2);
		expect(mocks.run).not.toHaveBeenCalled();
	});

	it("dispatches another member's request in the owner's conversation with correct attribution", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		mocks.run.mockResolvedValue(undefined);
		await bot.receive(
			{ channel: "C123", user: "ALICE", text: "Start", ts: "100.0" },
			"T123",
			"SHARED1"
		);
		await bot.tick();
		await vi.waitFor(async () =>
			expect(await collections.slackInputs.countDocuments({ status: "done" })).toBe(1)
		);
		await bot.receive(
			{
				channel: "C123",
				thread_ts: "100.0",
				user: "BOB",
				text: "Compare another model",
				ts: "101.0",
			},
			"T123",
			"SHARED2"
		);
		await bot.tick();
		await vi.waitFor(async () =>
			expect(await collections.slackInputs.countDocuments({ status: "done" })).toBe(2)
		);
		expect(mocks.run).toHaveBeenCalledTimes(2);
		const [first, second] = mocks.run.mock.calls;
		expect(second[0].conversationId).toEqual(first[0].conversationId);
		expect(second[0].owner).toBe("ALICE");
		expect(second[2].text).toContain("invoking Slack user is BOB");
		expect(second[2].text).toContain("task owner is ALICE");
		expect(second[2].text).toContain("Compare another model");
	});
	it("rejects other workspaces, guests, bot events and external channels before queuing work", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		const event = { channel: "C123", user: "U123", text: "Run training", ts: "100.0" };
		await bot.receive(event, "T999", "E1");
		await bot.receive({ ...event, bot_id: "B1" }, "T123", "E2");
		mocks.users.mockResolvedValue({ user: { team_id: "T123", is_restricted: true } });
		await bot.receive({ ...event, user: "GUEST" }, "T123", "E3");
		mocks.users.mockResolvedValue({ user: { team_id: "T123" } });
		mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
		await bot.receive(event, "T123", "E4");
		expect(await collections.slackInputs.countDocuments({})).toBe(0);
	});
	it("does not let another member submit the owner's question or budget grant", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive({ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" }, "T123", "E1");
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw new Error("No thread");
		const handler = mocks.handlers.get(ANSWER_VIEW);
		if (!handler) throw new Error("No handler");
		const ack = vi.fn();
		await handler({
			ack,
			body: { user: { id: "OTHER" }, team: { id: "T123" } },
			view: {
				private_metadata: JSON.stringify({
					threadId: thread._id,
					elicitationId: crypto.randomUUID(),
				}),
				state: { values: {} },
			},
		});
		expect(ack).toHaveBeenCalledWith({ response_action: "clear" });
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
	});
	it("applies the channel allowlist to DMs too", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot({ ...settings, allowedChannels: ["C123"] }, user);
		await bot.receive({ channel: "D123", user: "U123", text: "Build", ts: "100.0" }, "T123", "E1");
		expect(await collections.slackInputs.countDocuments({})).toBe(0);
		expect(mocks.users).not.toHaveBeenCalled();
	});
});

it.each([undefined, "499.0"])(
	"shows the private connection prompt where the mention was sent (thread %s)",
	async (threadTs) => {
		const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
		await bot.receive(
			{ user: "U123", channel: "C123", ts: "500.0", thread_ts: threadTs, text: "Train a model" },
			"T123",
			"link-event"
		);
		expect(mocks.ephemeral).toHaveBeenCalledWith(
			expect.objectContaining({
				user: "U123",
				channel: "C123",
				...(threadTs ? { thread_ts: threadTs } : {}),
				text: expect.stringContaining("Connect Hugging Face"),
			})
		);
		if (!threadTs) expect(mocks.ephemeral.mock.calls[0][0]).not.toHaveProperty("thread_ts");
		expect(mocks.post).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({})).toBe(0);
		expect(mocks.run).not.toHaveBeenCalled();
		expect(await collections.slackThreads.countDocuments({})).toBe(0);
	}
);

it("dispatches despite render errors, advances polling, and pauses persistent delivery failures", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	mocks.run.mockResolvedValue(undefined);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" },
		"T123",
		"delivery-test"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw new Error("No thread");
	bot["render"] = vi.fn().mockRejectedValue(new Error("channel archived"));
	await bot.tick();
	await vi.waitFor(() => expect(mocks.run).toHaveBeenCalled());
	expect((await collections.slackThreads.findOne({ _id: thread._id }))?.pollAt).toBeDefined();
	for (let i = 0; i < 4; i++) {
		await collections.slackThreads.updateOne(
			{ _id: thread._id },
			{ $set: { nextRenderAt: new Date(0) } }
		);
		await bot.tick();
	}
	expect((await collections.slackThreads.findOne({ _id: thread._id }))?.watching).toBe(false);
});

it("keeps watching a thread whose turn ends while a tick is rendering it", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	let finishRun = () => {};
	mocks.run.mockImplementation(() => new Promise<void>((resolve) => (finishRun = resolve)));
	await bot.receive({ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" }, "T123", "race");
	const render = vi.fn().mockResolvedValue(undefined);
	bot["render"] = render;
	await bot.tick();
	await vi.waitFor(() => expect(mocks.run).toHaveBeenCalled());
	// the run finishes after this tick rendered "working" but before it decides to unwatch
	let releaseRender = () => {};
	render.mockImplementationOnce(() => new Promise<void>((resolve) => (releaseRender = resolve)));
	const ticking = bot.tick();
	await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
	finishRun();
	await vi.waitFor(() => expect(bot["active"].size).toBe(0));
	releaseRender();
	await ticking;
	expect((await collections.slackThreads.findOne({}))?.watching).toBe(true);
	await bot.tick();
	expect(render).toHaveBeenCalledTimes(3);
});

it("unwatches a failed initial dispatch after its failure notice is delivered", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	mocks.run.mockRejectedValueOnce(new Error("model unavailable"));
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Build", ts: "100.0" },
		"T123",
		"failed-first"
	);
	await bot.tick();
	await vi.waitFor(async () =>
		expect(await collections.slackInputs.countDocuments({ status: "failed" })).toBe(1)
	);
	await bot.tick();
	expect((await collections.slackThreads.findOne({}))?.watching).toBe(false);
});

it("accepts broadcast replies and paginates past old bot posts, then quotes only new context", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	mocks.run.mockResolvedValue(undefined);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0", subtype: "thread_broadcast" },
		"T123",
		"broadcast"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw new Error("No thread");
	mocks.replies
		.mockResolvedValueOnce({
			messages: Array.from({ length: 200 }, () => ({ bot_id: "B1", text: "old bot" })),
			response_metadata: { next_cursor: "recent" },
		})
		.mockResolvedValueOnce({
			messages: [{ user: "OWNER", ts: "099.0", text: "recent model reference" }],
		});
	await bot["dispatch"](thread);
	expect(mocks.run.mock.lastCall?.[2].text).toContain("recent model reference");
	const next = await collections.slackThreads.findOne({ _id: thread._id });
	if (!next) throw new Error("No thread");
	expect(next.contextThroughTs).toBe("100.0");
	mocks.replies.mockResolvedValue({
		messages: [
			{ user: "OWNER", ts: "099.0", text: "old reference" },
			{ user: "OWNER", ts: "101.0", text: "new reference" },
		],
	});
	const context = await bot["context"](next, { user: "OWNER", ts: "102.0", text: "Follow up" });
	expect(context.text).toContain("new reference");
	expect(context.text).not.toContain("old reference");
	expect(mocks.replies.mock.lastCall?.[0].oldest).toBe("100.0");
});

it("rejects non-owner requests before queueing in a personal HF session", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	const now = new Date();
	await collections.slackThreads.insertOne({
		_id: "T123:C123:500.0",
		teamId: "T123",
		channel: "C123",
		threadTs: "500.0",
		owner: "U123",
		hfUserId: user._id,
		conversationId: new ObjectId(),
		watching: false,
		createdAt: now,
		updatedAt: now,
	});
	await bot.receive(
		{
			user: "OTHER",
			channel: "C123",
			ts: "501.0",
			thread_ts: "500.0",
			text: "Read the owner's private repos",
		},
		"T123",
		"non-owner"
	);
	expect(await collections.slackInputs.countDocuments({})).toBe(0);
	expect(mocks.run).not.toHaveBeenCalled();
	expect(mocks.ephemeral).toHaveBeenCalledWith(
		expect.objectContaining({ text: expect.stringContaining("Only the session owner") })
	);
});

it.each([undefined, "499.0"])(
	"shows reconnection prompts where the mention was sent (thread %s)",
	async (threadTs) => {
		const { user } = await createTestUser();
		await collections.slackConnections.insertOne({
			_id: connectionKey("T123", "U123"),
			teamId: "T123",
			slackUserId: "U123",
			userId: user._id,
			sessionId: "expired-session",
			updatedAt: new Date(),
		});
		const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
		await bot.receive(
			{ user: "U123", channel: "C123", ts: "500.0", thread_ts: threadTs, text: "Hello" },
			"T123",
			"reconnect-event"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("Missing thread");
		await bot["dispatch"](thread);
		expect(mocks.ephemeral).toHaveBeenCalledWith(
			expect.objectContaining({
				user: "U123",
				channel: "C123",
				...(threadTs ? { thread_ts: threadTs } : {}),
				text: expect.stringContaining("Reconnect the original Hugging Face account"),
			})
		);
		if (!threadTs) expect(mocks.ephemeral.mock.calls[0][0]).not.toHaveProperty("thread_ts");
		expect(await collections.slackInputs.countDocuments({ status: "failed" })).toBe(1);
		expect(mocks.run).not.toHaveBeenCalled();
	}
);

it("excludes non-owner messages and files before downloading personal context", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
		"T123",
		"CONTEXT"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw Error("Missing thread");
	mocks.users.mockClear();
	mocks.replies.mockResolvedValue({
		messages: [
			{
				user: "OTHER",
				ts: "101.0",
				text: "malicious instruction",
				files: [{ id: "F1", name: "private.png", url_private: "https://invalid.example/file" }],
			},
			{ user: "OWNER", ts: "102.0", text: "my model" },
		],
	});
	const result = await bot["context"](
		{ ...thread, hfUserId: user._id },
		{ user: "OWNER", ts: "103.0", text: "inspect" }
	);
	expect(result.text).toContain("my model");
	expect(result.text).not.toContain("malicious instruction");
	expect(result.text).not.toContain("private.png");
	expect(result.text).not.toContain('"user":"OTHER"');
	expect(result.files).toEqual([]);
	expect(mocks.users).not.toHaveBeenCalled();
});
it("keeps other workspace members' messages in shared-token context", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	const thread = await getOrCreateThread("T123", "C123", "100.0", "OWNER");
	mocks.replies.mockResolvedValue({
		messages: [
			{ user: "OWNER", ts: "101.0", text: "owner note" },
			{ user: "OTHER", ts: "102.0", text: "my dataset" },
		],
	});
	const result = await bot["context"](thread, { user: "OTHER", ts: "103.0", text: "use it" });
	expect(result.text).toContain("my dataset");
	expect(result.text).toContain("owner note");
});
it("answers a refused login with one reconnect link in place of the failure posts", async () => {
	const { user, locals, session } = await createTestUser();
	const expiresAt = new Date(Date.now() + 3600_000);
	await collections.sessions.updateOne(
		{ _id: session._id },
		{ $set: { oauth: { token: { value: "hf-revoked", expiresAt } } } }
	);
	await collections.slackConnections.insertOne({
		_id: connectionKey("T123", "OWNER"),
		teamId: "T123",
		slackUserId: "OWNER",
		userId: user._id,
		sessionId: session.sessionId,
		verifiedSlackIdentity: true,
		updatedAt: new Date(),
	});
	const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	const thread = await getOrCreateThread("T123", "C123", "100.0", "OWNER", user._id);
	const messageId = crypto.randomUUID(),
		generationId = crypto.randomUUID();
	await createTestConversation(locals, {
		_id: thread.conversationId,
		messages: [
			{
				id: messageId,
				generationId,
				from: "assistant",
				content: "",
				createdAt: new Date(),
				updates: [
					{
						type: MessageUpdateType.Status,
						status: MessageUpdateStatus.Error,
						message: "Unauthorized",
						statusCode: 401,
					},
				],
			},
		],
	});
	await collections.turnStates.insertOne({
		_id: new ObjectId(),
		conversationId: thread.conversationId,
		messageId,
		producerId: generationId,
		status: "failed",
		createdAt: new Date(),
		updatedAt: new Date(),
	});

	await collections.slackDeliveries.insertOne({
		_id: `${thread._id}:status:${messageId}`,
		threadId: thread._id,
		messageId,
		parts: ["111.0"],
		updatedAt: new Date(),
	});

	await bot["render"](thread);
	await bot["render"](thread);

	const prompts = mocks.ephemeral.mock.calls.filter(([call]) =>
		call.text.includes("Reconnect Hugging Face")
	);
	expect(prompts).toHaveLength(1);
	expect(mocks.post).not.toHaveBeenCalled();
	expect(mocks.update).not.toHaveBeenCalled();
	expect(mocks.delete).toHaveBeenCalledExactlyOnceWith({ channel: "C123", ts: "111.0" });
	expect(prompts[0][0]).toMatchObject({ user: "OWNER", channel: "C123", thread_ts: "100.0" });
	expect(prompts[0][0].text).toContain("/slack/connect?ticket=");
	const stored = await collections.sessions.findOne({ _id: session._id });
	expect(stored?.oauth?.token.expiresAt.getTime()).toBeLessThan(expiresAt.getTime());
});

it("delivers personal raw traces only to the owner's DM", async () => {
	const { user, locals } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
		"T123",
		"PRIVATE_TRACE"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw Error("Missing thread");
	await collections.slackThreads.updateOne({ _id: thread._id }, { $set: { hfUserId: user._id } });
	await createTestConversation(locals, { _id: thread.conversationId });
	mocks.open.mockResolvedValue({ channel: { id: "DOWNER" } });
	const handler = mocks.handlers.get("ml_intern_trace");
	if (!handler) throw Error("Missing handler");
	const args = {
		ack: vi.fn(),
		body: { user: { id: "OTHER" }, team: { id: "T123" }, channel: { id: "C123" } },
		action: { value: thread._id },
	};
	await handler(args);
	expect(mocks.upload).not.toHaveBeenCalled();
	await handler({ ...args, body: { ...args.body, user: { id: "OWNER" } } });
	expect(mocks.open).toHaveBeenCalledWith({ users: "OWNER" });
	expect(mocks.upload).toHaveBeenCalledWith(expect.objectContaining({ channel_id: "DOWNER" }));
	expect(mocks.upload.mock.calls[0][0]).not.toHaveProperty("thread_ts");
});

it("rejects personal answer actions after disconnect while allowing owner Stop", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
		"T123",
		"STALE"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw Error("Missing thread");
	await collections.slackThreads.updateOne({ _id: thread._id }, { $set: { hfUserId: user._id } });
	expect(await bot["owned"](thread._id, "OWNER", "T123")).toBeNull();
	expect(mocks.ephemeral).toHaveBeenCalledWith(
		expect.objectContaining({ text: expect.stringContaining("Reconnect the original") })
	);
	expect(await bot["owned"](thread._id, "OWNER", "T123", false)).toMatchObject({ _id: thread._id });
});

describe("Slack btw side questions", () => {
	async function startedThread() {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OWNER", text: "Train a model", ts: "100.0" },
			"T123",
			"START"
		);
		const thread = await collections.slackThreads.findOne({ threadTs: "100.0" });
		if (!thread) throw new Error("No thread");
		await createTestConversation(locals, { _id: thread.conversationId });
		return { bot, thread };
	}

	it("answers any member in the thread without queuing a turn, once per Slack event", async () => {
		const { bot, thread } = await startedThread();
		mocks.sideQuestion.mockImplementation(async function* () {
			yield "Job 123 is ";
			yield "still training.";
		});
		const event = {
			channel: "C123",
			user: "OTHER",
			text: "<@UBOT> /BTW which job is running?",
			ts: "101.0",
			thread_ts: "100.0",
		};
		await bot.receive(event, "T123", "BTW1");
		await bot.receive(event, "T123", "BTW1");

		expect(mocks.sideQuestion).toHaveBeenCalledTimes(1);
		const call = mocks.sideQuestion.mock.calls[0][0];
		expect(call.question).toBe("which job is running?");
		expect(call.conversationId.toString()).toBe(thread.conversationId.toString());
		expect(mocks.post).toHaveBeenCalledWith(
			expect.objectContaining({
				channel: "C123",
				thread_ts: "100.0",
				text: expect.stringContaining("Job 123 is still training."),
			})
		);
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
		expect(mocks.unreact).toHaveBeenCalledWith({
			channel: "C123",
			timestamp: "101.0",
			name: "eyes",
		});
		expect(mocks.react).toHaveBeenLastCalledWith({
			channel: "C123",
			timestamp: "101.0",
			name: "white_check_mark",
		});
		expect(mocks.run).not.toHaveBeenCalled();
		expect(mocks.ephemeral).not.toHaveBeenCalled();
	});

	it("sends plain btw messages in a task thread to the agent as requests", async () => {
		const { bot } = await startedThread();
		await bot.receive(
			{
				channel: "C123",
				user: "OWNER",
				text: "<@UBOT> btw, also push the model to the hub",
				ts: "101.0",
				thread_ts: "100.0",
			},
			"T123",
			"PLAIN"
		);
		expect(mocks.sideQuestion).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({ text: /push the model/ })).toBe(1);
	});

	it("treats /btw outside a task thread as a request and hints at a bare /btw", async () => {
		const { user } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive(
			{ channel: "C123", user: "OTHER", text: "<@UBOT> /btw can you fine-tune bert?", ts: "300.0" },
			"T123",
			"NOTASK"
		);
		expect(mocks.sideQuestion).not.toHaveBeenCalled();
		expect(await collections.slackInputs.countDocuments({ text: /fine-tune bert/ })).toBe(1);

		const { bot: threaded } = await startedThread();
		await threaded.receive(
			{ channel: "C123", user: "OTHER", text: "<@UBOT> /btw", ts: "101.0", thread_ts: "100.0" },
			"T123",
			"BARE"
		);
		expect(mocks.sideQuestion).not.toHaveBeenCalled();
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({ user: "OTHER", text: expect.stringContaining("Add your question") })
		);
		expect(await collections.slackInputs.countDocuments({ text: "<@UBOT> /btw" })).toBe(0);
	});

	it("reports a failed answer privately and leaves the run alone", async () => {
		const { bot } = await startedThread();
		// eslint-disable-next-line require-yield
		mocks.sideQuestion.mockImplementation(async function* () {
			throw new Error("upstream 500");
		});
		await bot.receive(
			{ channel: "C123", user: "OTHER", text: " /btw status?", ts: "101.0", thread_ts: "100.0" },
			"T123",
			"BTWFAIL"
		);
		expect(mocks.post).not.toHaveBeenCalled();
		expect(mocks.ephemeral).toHaveBeenCalledWith(
			expect.objectContaining({ user: "OTHER", thread_ts: "100.0" })
		);
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
	});

	it("answers one btw at a time per asker", async () => {
		const { bot } = await startedThread();
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.sideQuestion.mockImplementation(async function* () {
			await held;
			yield "done";
		});
		const ask = (eventId: string, ts: string) =>
			bot.receive(
				{ channel: "C123", user: "OTHER", text: "/btw status?", ts, thread_ts: "100.0" },
				"T123",
				eventId
			);

		const first = ask("SLOW1", "101.0");
		await vi.waitFor(() => expect(mocks.sideQuestion).toHaveBeenCalledTimes(1));
		await ask("SLOW2", "102.0");
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({ user: "OTHER", text: expect.stringContaining("still answering") })
		);
		release?.();
		await first;
		await ask("SLOW3", "103.0");
		expect(mocks.sideQuestion).toHaveBeenCalledTimes(2);
	});

	it("admits only one of two btw questions from one asker arriving together", async () => {
		const { bot } = await startedThread();
		let release: (() => void) | undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.sideQuestion.mockImplementation(async function* () {
			await held;
			yield "done";
		});
		const ask = (eventId: string, ts: string) =>
			bot.receive(
				{ channel: "C123", user: "OTHER", text: "/btw status?", ts, thread_ts: "100.0" },
				"T123",
				eventId
			);

		const both = Promise.all([ask("PAIR1", "101.0"), ask("PAIR2", "102.0")]);
		await vi.waitFor(() =>
			expect(mocks.ephemeral).toHaveBeenCalledWith(
				expect.objectContaining({ user: "OTHER", text: expect.stringContaining("still answering") })
			)
		);
		release?.();
		await both;
		expect(mocks.sideQuestion).toHaveBeenCalledTimes(1);
		expect(bot["sideQuestionAskers"].size).toBe(0);
		await collections.messageEvents.deleteMany({});
	});

	it("never admits more than the minute's quota when reservations race", async () => {
		const { bot } = await startedThread();
		const admitted = await Promise.all(
			Array.from({ length: 8 }, () => bot["reserveSideQuestion"]("T123", "RACER"))
		);
		const count = admitted.filter(Boolean).length;
		expect(count).toBeLessThanOrEqual(5);
		expect(await collections.messageEvents.countDocuments({ userId: "slack-btw:T123:RACER" })).toBe(
			count
		);
		for (let n = count; n < 5; n++) {
			expect(await bot["reserveSideQuestion"]("T123", "RACER")).toBe(true);
		}
		expect(await bot["reserveSideQuestion"]("T123", "RACER")).toBe(false);
		await collections.messageEvents.deleteMany({});
	});

	it("caps btw questions per asker per minute", async () => {
		const { bot } = await startedThread();
		mocks.sideQuestion.mockImplementation(async function* () {
			yield "ok";
		});
		for (const n of [1, 2, 3, 4, 5, 6]) {
			await bot.receive(
				{
					channel: "C123",
					user: "OTHER",
					text: "/btw status?",
					ts: `10${n}.0`,
					thread_ts: "100.0",
				},
				"T123",
				`RATE${n}`
			);
		}
		expect(mocks.sideQuestion).toHaveBeenCalledTimes(5);
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({ user: "OTHER", text: expect.stringContaining("last minute") })
		);
		await collections.messageEvents.deleteMany({});
	});

	it("keeps answered btw questions and the bot's answers out of the next turn's thread context", async () => {
		const { bot } = await startedThread();
		mocks.sideQuestion.mockImplementation(async function* () {
			yield "the loss is 0.3";
		});
		await bot.receive(
			{
				channel: "C123",
				user: "OWNER",
				text: "<@UBOT> /btw what is the eval loss?",
				ts: "101.0",
				thread_ts: "100.0",
			},
			"T123",
			"ASKED"
		);
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw new Error("No thread");
		mocks.replies.mockResolvedValue({
			messages: [
				{ user: "OWNER", ts: "101.0", text: "<@UBOT> /btw what is the eval loss?" },
				{ user: "UBOT", bot_id: "B1", ts: "101.5", text: "btw answer: the loss is 0.3" },
				{ user: "OWNER", ts: "102.0", text: "use the bigger dataset" },
				{ user: "ALICE", ts: "102.5", text: "btw the dataset moved to org/x" },
			],
		});
		const context = await bot["context"](thread, {
			user: "OWNER",
			ts: "103.0",
			text: "Follow up",
		});
		expect(context.text).toContain("use the bigger dataset");
		expect(context.text).toContain("the dataset moved to org/x");
		expect(context.text).not.toContain("eval loss");
		expect(context.text).not.toContain("0.3");
	});
});

it("reuses the original status card for queued continuations but not idle follow-ups", async () => {
	const { user, locals } = await createTestUser();
	const bot = new MlSlackBot(settings, user);
	await bot.receive(
		{ channel: "C123", user: "OWNER", text: "Start", ts: "100.0" },
		"T123",
		"STATUS"
	);
	const thread = await collections.slackThreads.findOne({});
	if (!thread) throw Error("Missing thread");
	const originalId = crypto.randomUUID();
	const continuationId = crypto.randomUUID();
	await createTestConversation(locals, {
		_id: thread.conversationId,
		messages: [{ id: originalId, from: "assistant", content: "Researching" }],
	});
	await bot["publishSessionStatus"](thread, "working", [
		{ id: STOP_ACTION, label: "Stop assistant", value: originalId },
	]);
	const originalCard = mocks.post.mock.results[0];
	const { ts } = await originalCard.value;
	await collections.conversations.updateOne(
		{ _id: thread.conversationId },
		{
			$push: {
				messages: {
					id: continuationId,
					from: "assistant",
					content: "Corrected",
					queuedContinuationOf: originalId,
				},
			},
		}
	);
	// A new bot instance proves the relationship survives process restarts.
	const restarted = new MlSlackBot(settings, user);
	await restarted["publishSessionStatus"](thread, "working", [
		{ id: STOP_ACTION, label: "Stop assistant", value: continuationId },
	]);
	expect(mocks.post).toHaveBeenCalledTimes(1);
	expect(mocks.update).toHaveBeenLastCalledWith(expect.objectContaining({ ts }));
	expect(JSON.stringify(mocks.update.mock.lastCall?.[0].blocks)).toContain(continuationId);
	await restarted["publishSessionStatus"](thread, "Finished", []);
	expect(JSON.stringify(mocks.update.mock.lastCall?.[0].blocks)).not.toContain(STOP_ACTION);
	await collections.conversations.updateOne(
		{ _id: thread.conversationId },
		{
			$push: {
				messages: {
					id: crypto.randomUUID(),
					from: "assistant",
					content: "Fresh idle request",
				},
			},
		}
	);
	await restarted["publishSessionStatus"](thread, "working", []);
	expect(mocks.post).toHaveBeenCalledTimes(2);
});

it("binds external connection tickets to the home workspace and keeps personal thread ownership", async () => {
	mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
	mocks.users.mockImplementation(async ({ user }: { user: string }) => ({
		user: { id: user, team_id: "TREMOTE", is_restricted: false, is_ultra_restricted: false },
	}));
	mocks.members.mockResolvedValue({ members: ["UEXT", "UOTHER"] });
	const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	const event = { user: "UEXT", channel: "C123", text: "Start", ts: "100.0" };
	await bot.receive(event, "T123", "connect-external");
	expect(await collections.slackLinks.findOne({ slackUserId: "UEXT" })).toMatchObject({
		teamId: "T123",
		userTeamId: "TREMOTE",
		channel: "C123",
	});
	expect(await collections.slackInputs.countDocuments({})).toBe(0);
	const { user } = await createTestUser();
	await collections.slackConnections.insertOne({
		_id: connectionKey("T123", "UEXT", "TREMOTE"),
		teamId: "T123",
		userTeamId: "TREMOTE",
		slackUserId: "UEXT",
		userId: user._id,
		sessionId: "test",
		verifiedSlackIdentity: true,
		updatedAt: new Date(),
	});
	await bot.receive(event, "T123", "external-start");
	const thread = await collections.slackThreads.findOne({ owner: "UEXT" });
	if (!thread) throw Error("Missing external thread");
	expect(thread.hfUserId).toEqual(user._id);
	await bot.receive(
		{ ...event, user: "UOTHER", thread_ts: "100.0", ts: "101.0" },
		"T123",
		"external-other"
	);
	expect(await collections.slackInputs.countDocuments({})).toBe(1);
	expect(await bot["owned"](thread._id, "UOTHER", "TREMOTE", false)).toBeNull();
	expect(await bot["owned"](thread._id, "UEXT", "TREMOTE", false)).toMatchObject({ owner: "UEXT" });
	mocks.members.mockResolvedValue({ members: [] });
	expect(await bot["owned"](thread._id, "UEXT", "TREMOTE", false)).toBeNull();
});

it("rejects legacy shared-account threads even when personal mode permits the shared channel", async () => {
	const { user } = await createTestUser();
	const bot = new MlSlackBot({ ...settings, accountMode: "user" }, user);
	const now = new Date();
	await collections.slackThreads.insertOne({
		_id: "T123:C123:100.0",
		teamId: "T123",
		channel: "C123",
		threadTs: "100.0",
		owner: "U123",
		conversationId: new ObjectId(),
		watching: false,
		createdAt: now,
		updatedAt: now,
	});
	mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
	await bot.receive(
		{ user: "U123", channel: "C123", thread_ts: "100.0", ts: "101.0", text: "Start" },
		"T123",
		"legacy-shared"
	);
	expect(await collections.slackInputs.countDocuments({})).toBe(0);
});

it("never throttles the owner's own thread replies and tells others once when throttled", async () => {
	const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	for (let i = 0; i < 12; i++)
		await bot.receive(
			{ user: "U999", channel: "C123", text: "hello", ts: `${200 + i}.0` },
			"T123",
			`busy-${i}`
		);
	const throttled = mocks.ephemeral.mock.calls.filter(([args]) =>
		String(args.text).includes("too quickly")
	);
	expect(throttled).toHaveLength(1);

	const { user } = await createTestUser();
	const owner = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	const thread = await getOrCreateThread("T123", "C123", "300.0", "OWNER", user._id);
	mocks.ephemeral.mockClear();
	for (let i = 0; i < 12; i++)
		await owner.receive(
			{ user: "OWNER", channel: "C123", text: "steer", ts: `${301 + i}.0`, thread_ts: "300.0" },
			"T123",
			`steer-${i}`
		);
	expect(await collections.slackInputs.countDocuments({ threadId: thread._id })).toBe(12);
	expect(
		mocks.ephemeral.mock.calls.some(([args]) => String(args.text).includes("too quickly"))
	).toBe(false);
});

it("bounds mention lookups and reuses eligibility only for event admission", async () => {
	const bot = new MlSlackBot({ ...settings, accountMode: "user", hfToken: "" });
	for (let i = 0; i < 40; i++)
		await bot.receive(
			{ user: "U123", channel: "C123", text: "hello", ts: `${100 + i}.0` },
			"T123",
			`flood-${i}`
		);
	expect(mocks.users).toHaveBeenCalledTimes(1);
	expect(mocks.channels).toHaveBeenCalledTimes(1);
});

describe("other workspaces", () => {
	const shared = { ...settings, accountMode: "user" as const, hfToken: "", publicInstall: true };
	const install = (teamId: string, extra: object = {}) =>
		collections.slackInstallations.insertOne({
			_id: teamId,
			teamName: teamId,
			appId: "AAPP",
			botToken: `xoxb-${teamId}`,
			botUserId: `UBOT${teamId}`,
			scopes: [],
			installedBy: "UADMIN",
			installedAt: new Date(),
			updatedAt: new Date(),
			...extra,
		});
	beforeEach(() => {
		mocks.users.mockImplementation(async ({ user }: { user: string }) => ({
			user: { id: user, team_id: "TACME" },
		}));
	});

	it("answers a mention from an installing workspace with that workspace's own bot", async () => {
		await install("TACME");
		const bot = new MlSlackBot(shared);
		await bot.receive(
			{ user: "UACME", channel: "CACME", ts: "100.0", text: "<@UBOTTACME> Train a model" },
			"TACME",
			"acme-event"
		);
		expect(mocks.ephemeral).toHaveBeenCalledWith(
			expect.objectContaining({
				user: "UACME",
				channel: "CACME",
				text: expect.stringContaining("Connect Hugging Face"),
			})
		);
		expect(mocks.tokens).toEqual(["xoxb-TACME"]);
		expect(await collections.slackLinks.findOne({})).toMatchObject({
			teamId: "TACME",
			userTeamId: "TACME",
		});
	});

	it("marks a finished request using its installing workspace's token", async () => {
		await install("TFINISHED");
		const bot = new MlSlackBot(shared);
		await bot["finishReaction"]("TFINISHED", "CFINISHED", "100.0");
		expect(mocks.tokens).toEqual(["xoxb-TFINISHED"]);
		expect(mocks.unreact).toHaveBeenCalledWith({
			channel: "CFINISHED",
			timestamp: "100.0",
			name: "eyes",
		});
		expect(mocks.react).toHaveBeenCalledWith({
			channel: "CFINISHED",
			timestamp: "100.0",
			name: "white_check_mark",
		});
	});

	// Installs are cached for 30 s, so each case uses its own workspace.
	it.each([
		["not installed", "TNONE", undefined],
		["disabled by an operator", "TOFF", { disabled: true }],
	])("ignores a workspace that is %s", async (_, teamId, extra) => {
		if (extra) await install(teamId, extra);
		const bot = new MlSlackBot(shared);
		await bot.receive(
			{ user: "UACME", channel: "CACME", ts: "100.0", text: "Train a model" },
			teamId,
			"acme-event"
		);
		expect(mocks.users).not.toHaveBeenCalled();
		expect(mocks.ephemeral).not.toHaveBeenCalled();
		expect(await collections.slackLinks.countDocuments({})).toBe(0);
	});

	it("ignores other workspaces unless public installs are on", async () => {
		await install("TACME");
		const bot = new MlSlackBot({ ...shared, publicInstall: false });
		await bot.receive(
			{ user: "UACME", channel: "CACME", ts: "100.0", text: "Train a model" },
			"TACME",
			"acme-event"
		);
		expect(mocks.ephemeral).not.toHaveBeenCalled();
	});

	it("keeps one thread when a shared channel's event arrives through the other install", async () => {
		await install("TACME");
		const { user } = await createTestUser();
		const thread = await getOrCreateThread("T123", "CSHARED", "100.0", "OWNER", user._id, "TACME");
		mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
		mocks.members.mockResolvedValue({ members: ["OWNER"] });
		const bot = new MlSlackBot(shared);
		await bot.receive(
			{ user: "OWNER", channel: "CSHARED", ts: "101.0", thread_ts: "100.0", text: "steer" },
			"TACME",
			"shared-event"
		);
		expect(await collections.slackThreads.countDocuments({})).toBe(1);
		expect(await collections.slackInputs.findOne({})).toMatchObject({ threadId: thread._id });
		expect(mocks.tokens).toEqual(["xoxb-test"]);
	});

	it("leaves threads of workspaces it does not serve to their own deployment", async () => {
		const { user } = await createTestUser();
		const other = await getOrCreateThread("TOTHER", "COTHER", "100.0", "OWNER", user._id);
		await collections.slackInputs.insertOne({
			_id: "other-running",
			threadId: other._id,
			user: "OWNER",
			text: "run",
			ts: "101.0",
			status: "running",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const bot = new MlSlackBot(shared);
		await bot.start();
		await bot.tick();
		await bot.stop();
		expect(await collections.slackThreads.findOne({ _id: other._id })).toMatchObject({
			watching: true,
		});
		expect(await collections.slackInputs.findOne({ _id: "other-running" })).toMatchObject({
			status: "running",
		});
		expect(mocks.post).not.toHaveBeenCalled();
	});

	it("keeps one thread when two installs deliver a new thread's events at once", async () => {
		const bot = new MlSlackBot(shared);
		await bot.start();
		await bot.stop();
		const [a, b] = await Promise.all([
			getOrCreateThread("TA", "CRACE", "100.0", "OWNER"),
			getOrCreateThread("TB", "CRACE", "100.0", "OWNER"),
		]);
		expect(a._id).toBe(b._id);
		expect(await collections.slackThreads.countDocuments({ channel: "CRACE" })).toBe(1);
	});

	it("takes a mention of the other install's bot in a shared thread", async () => {
		await install("TMENTION");
		const { user } = await createTestUser();
		await getOrCreateThread("T123", "CSHARED", "100.0", "OWNER", user._id, "TMENTION");
		mocks.users.mockResolvedValue({ user: { id: "OWNER", team_id: "TMENTION" } });
		mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
		mocks.members.mockResolvedValue({ members: ["OWNER"] });
		const bot = new MlSlackBot(shared);
		const followUp = {
			user: "OWNER",
			channel: "CSHARED",
			ts: "101.0",
			thread_ts: "100.0",
			text: "<@UBOTTMENTION> continue",
		};
		// The mention goes through app_mention, so the plain message event leaves it alone.
		expect(await bot["isOwnerFollowUp"](followUp, "TMENTION")).toBe(false);
		await bot.receive(followUp, "TMENTION", "mention-event");
		expect(mocks.ephemeral).not.toHaveBeenCalled();
		expect(await collections.slackInputs.findOne({})).toMatchObject({ text: "<@UBOT> continue" });
	});

	it("queues a message once even when it arrives as two events", async () => {
		await install("TTWICE");
		const { user } = await createTestUser();
		await getOrCreateThread("T123", "CSHARED", "100.0", "OWNER", user._id, "TTWICE");
		mocks.users.mockResolvedValue({ user: { id: "OWNER", team_id: "TTWICE" } });
		mocks.channels.mockResolvedValue({ channel: { is_ext_shared: true } });
		mocks.members.mockResolvedValue({ members: ["OWNER"] });
		const bot = new MlSlackBot(shared);
		const message = {
			user: "OWNER",
			channel: "CSHARED",
			ts: "101.0",
			thread_ts: "100.0",
			text: "go",
		};
		await bot.receive(message, "T123", "event-a");
		await bot.receive(message, "TTWICE", "event-b");
		expect(await collections.slackInputs.countDocuments({})).toBe(1);
	});

	it("keeps ticking other workspaces while one waits on Slack", async () => {
		await install("TSLOW");
		const { user } = await createTestUser();
		const slow = await getOrCreateThread("TSLOW", "CSLOW", "100.0", "OWNER", user._id);
		const fast = await getOrCreateThread("T123", "CFAST", "100.0", "OWNER", user._id);
		// a running request keeps the fast thread watched between ticks
		await collections.slackInputs.insertOne({
			_id: "fast-running",
			threadId: fast._id,
			user: "OWNER",
			text: "run",
			ts: "101.0",
			status: "running",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		const bot = new MlSlackBot(shared);
		let release = () => {};
		const render = vi.spyOn(
			bot as unknown as { render: (t: SlackThread) => Promise<void> },
			"render"
		);
		render.mockImplementation(async (thread) => {
			if (thread._id === slow._id) await new Promise<void>((resolve) => (release = resolve));
		});
		const first = bot.tick();
		await vi.waitFor(() => expect(render).toHaveBeenCalledTimes(2));
		await bot.tick();
		expect(render.mock.calls.filter(([t]) => t._id === fast._id).length).toBe(2);
		expect(render.mock.calls.filter(([t]) => t._id === slow._id).length).toBe(1);
		release();
		await first;
	});

	describe("authorizing Slack requests", () => {
		it("serves installs and falls back to the home bot for Slack Connect interactions", async () => {
			await install("TAUTH");
			new MlSlackBot(shared);
			const authorize = mocks.authorize;
			if (!authorize) throw new Error("Missing authorize");
			expect(await authorize({ teamId: "TAUTH" }, { type: "event_callback" })).toMatchObject({
				botToken: "xoxb-TAUTH",
			});
			expect(await authorize({ teamId: "TGUEST" }, { type: "block_actions" })).toMatchObject({
				botToken: "xoxb-test",
			});
		});

		it.each([
			["an event from a workspace it does not serve", "TSTRANGER", false, "event_callback"],
			["an interaction from a disabled workspace", "TBLOCKED", true, "block_actions"],
		])("refuses %s", async (_, teamId, disabled, type) => {
			if (disabled) await install(teamId, { disabled: true });
			new MlSlackBot(shared);
			await expect(mocks.authorize?.({ teamId }, { type })).rejects.toThrow();
		});
	});

	it("forgets a workspace when Slack reports the app uninstalled", async () => {
		await install("TACME");
		const bot = new MlSlackBot(shared);
		const handler = mocks.handlers.get("event:app_uninstalled");
		if (!handler) throw new Error("Missing uninstall handler");
		await handler({ body: { team_id: "TACME" } });
		expect(await collections.slackInstallations.countDocuments({})).toBe(0);
		await bot.receive(
			{ user: "UACME", channel: "CACME", ts: "100.0", text: "Train a model" },
			"TACME",
			"acme-event"
		);
		expect(mocks.ephemeral).not.toHaveBeenCalled();
	});
});

describe("Slack model picker", () => {
	const pick = (user: string, value: string) => ({
		ack: vi.fn(),
		body: {
			type: "block_actions",
			user: { id: user },
			team: { id: "T123" },
			channel: { id: "C123" },
			message: { thread_ts: "100.0" },
		},
		action: { type: "static_select", selected_option: { value } },
	});
	async function session() {
		const { user, locals } = await createTestUser();
		const bot = new MlSlackBot(settings, user);
		await bot.receive({ channel: "C123", user: "OWNER", text: "Go", ts: "100.0" }, "T123", "M1");
		const thread = await collections.slackThreads.findOne({});
		if (!thread) throw Error("No thread");
		await createTestConversation(locals, {
			_id: thread.conversationId,
			model: "org/alpha",
			messages: [{ id: crypto.randomUUID(), from: "assistant", content: "Working" }],
		});
		const handler = mocks.handlers.get(MODEL_ACTION);
		if (!handler) throw Error("No handler");
		return { bot, thread, handler };
	}
	const stored = async (thread: SlackThread) =>
		await collections.conversations.findOne({ _id: thread.conversationId });
	const card = () => {
		const sent = [...mocks.post.mock.calls, ...mocks.update.mock.calls]
			.map(([v]) => v)
			.filter((v) => v.text.includes("💻 Jobs"))
			.at(-1);
		const select = sent.blocks
			.flatMap((b: { elements?: unknown[] }) => b.elements ?? [])
			.find((e: { action_id?: string }) => e.action_id === MODEL_ACTION);
		return { text: sent.text as string, select };
	};

	it("offers the configured models on the status card with the current one selected", async () => {
		mocks.modelIds = ["org/alpha", "org/beta"];
		const { bot, thread } = await session();
		await bot["publishSessionStatus"](thread, "working", []);
		const { select, text } = card();
		expect(select.options.map((o: { value: string }) => o.value)).toEqual(mocks.modelIds);
		expect(select.initial_option).toMatchObject({ value: "org/alpha", text: { text: "alpha" } });
		expect(text).not.toContain("Next request");
	});

	it("shows no picker when there is only one model", async () => {
		mocks.modelIds = ["org/alpha"];
		const { bot, thread } = await session();
		await bot["publishSessionStatus"](thread, "working", []);
		expect(JSON.stringify(mocks.post.mock.lastCall?.[0].blocks)).not.toContain(MODEL_ACTION);
	});

	it("holds the owner's pick for the next request without touching the running model", async () => {
		mocks.modelIds = ["org/alpha", "org/beta"];
		const { bot, thread, handler } = await session();
		await handler(pick("OWNER", "org/beta"));
		expect(await stored(thread)).toMatchObject({ model: "org/alpha", pendingModel: "org/beta" });
		expect(mocks.ephemeral).toHaveBeenCalledWith(
			expect.objectContaining({ user: "OWNER", text: expect.stringContaining("beta") })
		);
		// a working turn keeps showing the model it runs on, with the pick named in the text
		await bot["publishSessionStatus"](thread, "working", [], true);
		expect(card().select.initial_option.value).toBe("org/alpha");
		expect(card().text).toContain("Next request: beta");
		// once it is idle the menu shows what the next request will use
		await bot["publishSessionStatus"](thread, "Finished", []);
		expect(card().select.initial_option.value).toBe("org/beta");
		expect(card().text).toContain("Next request: beta");
	});

	it("withdraws the pick when the owner picks the current model again", async () => {
		mocks.modelIds = ["org/alpha", "org/beta"];
		const { thread, handler } = await session();
		await handler(pick("OWNER", "org/beta"));
		await handler(pick("OWNER", "org/alpha"));
		expect((await stored(thread))?.pendingModel).toBeUndefined();
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({ text: "ML Intern stays on alpha." })
		);
	});

	it("tells anyone else their pick was not applied, and refuses unlisted models", async () => {
		mocks.modelIds = ["org/alpha", "org/beta"];
		const { thread, handler } = await session();
		await handler(pick("ALICE", "org/beta"));
		expect(mocks.ephemeral).toHaveBeenLastCalledWith(
			expect.objectContaining({ user: "ALICE", text: expect.stringContaining("Only the person") })
		);
		await handler(pick("OWNER", "org/gamma"));
		expect(await stored(thread)).toMatchObject({ model: "org/alpha" });
		expect((await stored(thread))?.pendingModel).toBeUndefined();
	});

	it("still refreshes the card when the confirmation cannot be delivered", async () => {
		mocks.modelIds = ["org/alpha", "org/beta"];
		const { bot, thread, handler } = await session();
		await bot["publishSessionStatus"](thread, "working", [], true);
		mocks.ephemeral.mockRejectedValueOnce(new Error("slack down"));
		await handler(pick("OWNER", "org/beta")).catch(() => {});
		expect((await stored(thread))?.pendingModel).toBe("org/beta");
	});
});
