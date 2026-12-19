import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from "vitest";
import { get } from "svelte/store";
import { collections, ready } from "$lib/server/database";
import { createTestUser, cleanupTestData } from "$lib/server/api/__tests__/testHelpers";
import { testRequest } from "$lib/server/__tests__/testRequest";
import { POST as settingsPagePOST } from "../../routes/settings/(nav)/+server";
import { POST as settingsApiPOST } from "../../routes/api/v2/user/settings/+server";
import { DEFAULT_SETTINGS } from "$lib/types/Settings";

vi.mock("$app/environment", () => ({ browser: true, dev: false, building: false }));

const env = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("$lib/server/config", async (importOriginal) => {
	const actual = await importOriginal<typeof import("$lib/server/config")>();
	return {
		...actual,
		config: new Proxy(actual.config, {
			get: (target, prop) =>
				typeof prop === "string" && prop in env ? env[prop] : Reflect.get(target, prop),
		}),
	};
});
vi.mock("svelte", async (importOriginal) => {
	const actual = await importOriginal<typeof import("svelte")>();
	return { ...actual, setContext: (_key: unknown, value: unknown) => value };
});

import { createSettingsStore } from "./settings";

type Locals = App.Locals;

const ALPHA = "fake/alpha-chat";
const BETA = "fake/beta-chat";
/** Model ids may contain dots, which MongoDB treats as path separators in dotted keys. */
const DOTTED = "meta-llama/Llama-3.1-8B";

beforeAll(async () => {
	await ready;
}, 30000);

/**
 * Stands in for the browser: routes the store's POST /settings to the real
 * SvelteKit handler, authenticated as the given user.
 */
function serveSettingsFor(locals: Locals) {
	const bodies: Record<string, unknown>[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			const body = String(init.body);
			bodies.push(JSON.parse(body));
			return testRequest(settingsPagePOST as never, {
				path: "/settings",
				locals,
				method: "POST",
				body,
				headers: { "Content-Type": "application/json" },
			});
		})
	);
	return bodies;
}

function loadedSettings(customPrompts: Record<string, string>) {
	return {
		shareConversationsWithModelAuthors: true,
		welcomeModalSeen: false,
		welcomeModalSeenAt: null,
		mlInternOnboardingSeen: false,
		activeModel: BETA,
		customPrompts,
		customPromptsEnabled: {},
		multimodalOverrides: {},
		toolsOverrides: {},
		artifactsOverrides: {},
		hidePromptExamples: {},
		providerOverrides: {},
		reasoningEffortOverrides: {},
		reasoningOverrides: {},
		streamingMode: "smooth" as const,
		directPaste: false,
		hapticsEnabled: true,
	};
}

async function storedPrompts(userId: unknown) {
	const stored = await collections.settings.findOne({ userId } as never);
	return stored?.customPrompts;
}

async function saveFromOtherTab(locals: Locals, patch: Record<string, unknown>) {
	const res = await testRequest(settingsApiPOST, {
		path: "/api/v2/user/settings",
		locals,
		method: "POST",
		body: JSON.stringify({ ...patch, partial: true }),
		headers: { "Content-Type": "application/json" },
	});
	expect(res.status).toBe(200);
}

describe("settings saves from an older tab (#2834)", () => {
	beforeEach(async () => {
		await cleanupTestData();
	}, 20000);

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("keeps a system prompt saved in another tab when the older tab edits another model", async () => {
		const { user, locals } = await createTestUser();
		// Tab 1 opened settings while no prompts were saved.
		const tab1 = createSettingsStore(loadedSettings({}));
		const bodies = serveSettingsFor(locals);

		// Tab 2 saves a prompt for model A.
		await saveFromOtherTab(locals, { customPrompts: { [ALPHA]: "Always reply in French." } });

		// Tab 1 types a prompt for model B.
		tab1.update((s) => ({ ...s, customPrompts: { ...s.customPrompts, [BETA]: "Be brief." } }));
		await new Promise((r) => setTimeout(r, 450));

		expect(bodies).toEqual([{ customPrompts: { [BETA]: "Be brief." }, partial: true }]);
		expect(await storedPrompts(user._id)).toEqual({
			[ALPHA]: "Always reply in French.",
			[BETA]: "Be brief.",
		});
	});

	it("keeps a system prompt saved in another tab when the older tab only changes the active model", async () => {
		const { user, locals } = await createTestUser();
		const tab1 = createSettingsStore(
			loadedSettings({ [DOTTED]: "Old dotted prompt.", [BETA]: "" })
		);
		const bodies = serveSettingsFor(locals);

		await saveFromOtherTab(locals, {
			customPrompts: { [ALPHA]: "Always reply in French.", [DOTTED]: "New dotted prompt." },
		});

		// "New chat" on model B's settings page.
		expect(await tab1.instantSet({ activeModel: ALPHA })).toBe(true);

		expect(bodies).toEqual([{ activeModel: ALPHA, partial: true }]);
		expect(await storedPrompts(user._id)).toEqual({
			[ALPHA]: "Always reply in French.",
			[DOTTED]: "New dotted prompt.",
		});
	});

	it("still deletes a per-model entry the tab removes, including ids with dots", async () => {
		const { user, locals } = await createTestUser();
		await collections.settings.insertOne({
			userId: user._id,
			customPrompts: { [ALPHA]: "Always reply in French." },
			providerOverrides: { [ALPHA]: "fastest", [DOTTED]: "cheapest", [BETA]: "auto" },
			reasoningEffortOverrides: { [DOTTED]: "high", [BETA]: "low" },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const tab1 = createSettingsStore({
			...loadedSettings({ [ALPHA]: "Always reply in French." }),
			providerOverrides: { [ALPHA]: "fastest", [DOTTED]: "cheapest", [BETA]: "auto" },
			reasoningEffortOverrides: { [DOTTED]: "high", [BETA]: "low" },
		});
		const bodies = serveSettingsFor(locals);

		// Picking the default provider removes that model's override.
		tab1.update((s) => {
			const providerOverrides = { ...s.providerOverrides };
			delete providerOverrides[DOTTED];
			return { ...s, providerOverrides };
		});
		await new Promise((r) => setTimeout(r, 450));
		// Choosing the default reasoning effort removes that model's override.
		await tab1.instantSet({ reasoningEffortOverrides: { [BETA]: "low" } });
		// Clearing a system prompt stores an empty string for that model only.
		tab1.update((s) => ({ ...s, customPrompts: { ...s.customPrompts, [ALPHA]: "" } }));
		await new Promise((r) => setTimeout(r, 450));

		expect(bodies).toEqual([
			{ providerOverrides: { [DOTTED]: null }, partial: true },
			{ reasoningEffortOverrides: { [DOTTED]: null }, partial: true },
			{ customPrompts: { [ALPHA]: "" }, partial: true },
		]);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.providerOverrides).toEqual({ [ALPHA]: "fastest", [BETA]: "auto" });
		expect(stored?.reasoningEffortOverrides).toEqual({ [BETA]: "low" });
		expect(stored?.customPrompts).toEqual({ [ALPHA]: "" });
	});

	it("debounced save merges with changes saved by another tab in between", async () => {
		const { user, locals } = await createTestUser();
		const tab1 = createSettingsStore(loadedSettings({ [ALPHA]: "a", [BETA]: "b" }));
		serveSettingsFor(locals);

		tab1.update((s) => ({ ...s, customPrompts: { ...s.customPrompts, [BETA]: "b2" } }));
		await new Promise((r) => setTimeout(r, 450));
		await saveFromOtherTab(locals, { customPrompts: { [ALPHA]: "a2" } });
		tab1.update((s) => ({ ...s, customPrompts: { ...s.customPrompts, [BETA]: "b3" } }));
		await new Promise((r) => setTimeout(r, 450));

		expect(await storedPrompts(user._id)).toEqual({ [ALPHA]: "a2", [BETA]: "b3" });
		expect(get(tab1).customPrompts[BETA]).toBe("b3");
	});
});

describe("partial settings updates on the server", () => {
	beforeEach(async () => {
		await cleanupTestData();
	}, 20000);

	it("merges partial per-model maps and leaves omitted fields untouched", async () => {
		const { user, locals } = await createTestUser();
		await collections.settings.insertOne({
			userId: user._id,
			activeModel: ALPHA,
			directPaste: true,
			customPrompts: { [ALPHA]: "Always reply in French.", [DOTTED]: "Dots." },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		await saveFromOtherTab(locals, { customPrompts: { [BETA]: "Be brief." } });

		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.customPrompts).toEqual({
			[ALPHA]: "Always reply in French.",
			[DOTTED]: "Dots.",
			[BETA]: "Be brief.",
		});
		expect(stored?.activeModel).toBe(ALPHA);
		expect(stored?.directPaste).toBe(true);
	});

	it("creates the settings document when a partial update arrives first", async () => {
		const { user, locals } = await createTestUser();
		await saveFromOtherTab(locals, { customPrompts: { [DOTTED]: "Dots." } });
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.customPrompts).toEqual({ [DOTTED]: "Dots." });
		expect(stored?.createdAt).toBeInstanceOf(Date);
		expect(stored?.updatedAt).toBeInstanceOf(Date);
	});

	it("rejects invalid values in partial updates", async () => {
		const { locals } = await createTestUser();
		const res = await testRequest(settingsApiPOST, {
			path: "/api/v2/user/settings",
			locals,
			method: "POST",
			body: JSON.stringify({ partial: true, customPrompts: { [ALPHA]: 42 } }),
			headers: { "Content-Type": "application/json" },
		});
		expect(res.status).toBe(400);
	});

	it("keeps replacing whole maps for full snapshots without the partial flag", async () => {
		const { user, locals } = await createTestUser();
		await collections.settings.insertOne({
			userId: user._id,
			customPrompts: { [ALPHA]: "Always reply in French." },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		const res = await testRequest(settingsApiPOST, {
			path: "/api/v2/user/settings",
			locals,
			method: "POST",
			body: JSON.stringify({ customPrompts: { [BETA]: "Be brief." } }),
			headers: { "Content-Type": "application/json" },
		});
		expect(res.status).toBe(200);
		expect(await storedPrompts(user._id)).toEqual({ [BETA]: "Be brief." });
	});
});

describe("Codex review follow-ups on partial settings updates", () => {
	const GROUP_ALLOWED = "65f000000000000000000001";
	const GROUP_OTHER_ALLOWED = "65f000000000000000000002";
	const GROUP_FORBIDDEN = "65f0000000000000000000ff";

	beforeEach(async () => {
		await cleanupTestData();
		env.isHuggingChat = true;
	}, 20000);

	afterEach(() => {
		env.isHuggingChat = false;
		vi.unstubAllGlobals();
	});

	async function postPartial(locals: Locals, patch: Record<string, unknown>) {
		return testRequest(settingsApiPOST, {
			path: "/api/v2/user/settings",
			locals,
			method: "POST",
			body: JSON.stringify({ ...patch, partial: true }),
			headers: { "Content-Type": "application/json" },
		});
	}

	/** Hugging Face userinfo: member of "acme", may bill two of its resource groups. */
	function stubUserInfo() {
		const fetchMock = vi.fn(async () =>
			Response.json({
				canPay: true,
				orgs: [
					{
						sub: "org-acme",
						name: "Acme",
						preferred_username: "acme",
						plan: "team",
						roleInOrg: "member",
						resourceGroups: [
							{ sub: GROUP_ALLOWED, name: "Allowed", role: "write" },
							{ sub: GROUP_OTHER_ALLOWED, name: "Other", role: "admin" },
						],
					},
				],
			})
		);
		vi.stubGlobal("fetch", fetchMock);
		return fetchMock;
	}

	it("checks resource-group membership when a partial save only changes the group", async () => {
		const { user, locals } = await createTestUser();
		locals.token = "hf-token";
		await collections.settings.insertOne({
			userId: user._id,
			billingOrganization: "acme",
			billingResourceGroup: GROUP_ALLOWED,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		stubUserInfo();

		const res = await postPartial(locals, { billingResourceGroup: GROUP_FORBIDDEN });

		expect(res.status).toBe(400);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.billingResourceGroup).toBe(GROUP_ALLOWED);
		expect(stored?.billingOrganization).toBe("acme");
	});

	it("still saves a resource group the user may bill when only the group changes", async () => {
		const { user, locals } = await createTestUser();
		locals.token = "hf-token";
		await collections.settings.insertOne({
			userId: user._id,
			billingOrganization: "acme",
			billingResourceGroup: GROUP_ALLOWED,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		stubUserInfo();

		const res = await postPartial(locals, { billingResourceGroup: GROUP_OTHER_ALLOWED });

		expect(res.status).toBe(200);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.billingResourceGroup).toBe(GROUP_OTHER_ALLOWED);
		expect(stored?.billingOrganization).toBe("acme");
	});

	it("checks the stored resource group against a new organization sent on its own", async () => {
		const { user, locals } = await createTestUser();
		locals.token = "hf-token";
		await collections.settings.insertOne({
			userId: user._id,
			billingOrganization: "acme",
			billingResourceGroup: GROUP_ALLOWED,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);
		// The user can also bill "beta", but GROUP_ALLOWED belongs to "acme".
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					canPay: true,
					orgs: [
						{
							sub: "org-acme",
							name: "Acme",
							preferred_username: "acme",
							plan: "team",
							roleInOrg: "member",
							resourceGroups: [{ sub: GROUP_ALLOWED, name: "Allowed", role: "write" }],
						},
						{
							sub: "org-beta",
							name: "Beta",
							preferred_username: "beta",
							plan: "team",
							roleInOrg: "member",
							resourceGroups: [],
						},
					],
				})
			)
		);

		const res = await postPartial(locals, { billingOrganization: "beta" });

		expect(res.status).toBe(400);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.billingOrganization).toBe("acme");
		expect(stored?.billingResourceGroup).toBe(GROUP_ALLOWED);
	});

	it("rejects a resource group without an organization, as full saves do", async () => {
		const { user, locals } = await createTestUser();
		locals.token = "hf-token";
		stubUserInfo();

		const res = await postPartial(locals, { billingResourceGroup: GROUP_ALLOWED });

		expect(res.status).toBe(400);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.billingResourceGroup).toBeUndefined();
	});

	it("clears legacy disabled override maps on HuggingChat instead of merging an empty patch", async () => {
		const { user, locals } = await createTestUser();
		await collections.settings.insertOne({
			userId: user._id,
			reasoningOverrides: { [ALPHA]: false },
			toolsOverrides: { [DOTTED]: true },
			multimodalOverrides: { [BETA]: true },
			customPrompts: { [ALPHA]: "Keep me." },
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		const res = await postPartial(locals, {
			reasoningOverrides: {},
			toolsOverrides: { [DOTTED]: null },
			multimodalOverrides: {},
		});

		expect(res.status).toBe(200);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.reasoningOverrides).toEqual({});
		expect(stored?.toolsOverrides).toEqual({});
		expect(stored?.multimodalOverrides).toEqual({});
		expect(stored?.customPrompts).toEqual({ [ALPHA]: "Keep me." });
	});

	it("stores defaults when a partial save creates the settings document", async () => {
		const { user, locals } = await createTestUser();

		const res = await postPartial(locals, { welcomeModalSeen: true });

		expect(res.status).toBe(200);
		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.welcomeModalSeenAt).toBeInstanceOf(Date);
		expect(stored?.shareConversationsWithModelAuthors).toBe(true);
		expect(stored?.activeModel).toBe(DEFAULT_SETTINGS.activeModel);
		expect(stored?.streamingMode).toBe("smooth");
		expect(stored?.directPaste).toBe(false);
		expect(stored?.hapticsEnabled).toBe(true);
		expect(stored?.customPrompts).toEqual({});
		expect(stored?.hidePromptExamples).toEqual({});
		expect(stored as Record<string, unknown>).not.toHaveProperty("__settingsInsert");
	});

	it("keeps values the partial save carries when it creates the document", async () => {
		const { user, locals } = await createTestUser();

		await postPartial(locals, {
			shareConversationsWithModelAuthors: false,
			customPrompts: { [DOTTED]: "Dots." },
		});

		const stored = await collections.settings.findOne({ userId: user._id });
		expect(stored?.shareConversationsWithModelAuthors).toBe(false);
		expect(stored?.customPrompts).toEqual({ [DOTTED]: "Dots." });
		expect(stored?.directPaste).toBe(false);
	});

	it("does not add defaults to an existing document that omits them", async () => {
		const { user, locals } = await createTestUser();
		await collections.settings.insertOne({
			userId: user._id,
			shareConversationsWithModelAuthors: false,
			createdAt: new Date(),
			updatedAt: new Date(),
		} as never);

		await postPartial(locals, { directPaste: true });

		const stored = (await collections.settings.findOne({ userId: user._id })) as Record<
			string,
			unknown
		> | null;
		expect(stored?.shareConversationsWithModelAuthors).toBe(false);
		expect(stored?.directPaste).toBe(true);
		expect(stored).not.toHaveProperty("hapticsEnabled");
		expect(stored).not.toHaveProperty("customPrompts");
		expect(stored).not.toHaveProperty("__settingsInsert");
	});
});
