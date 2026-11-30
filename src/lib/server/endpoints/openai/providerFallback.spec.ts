import { afterEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({ isHuggingChat: true }));
vi.mock("$lib/server/config", () => ({
	config: {
		get isHuggingChat() {
			return mocked.isHuggingChat;
		},
	},
}));
vi.mock("$lib/server/logger", () => ({ logger: { warn: vi.fn() } }));

import { fetchWithProviderFallback, upstreamErrorCode } from "./providerFallback";

const URL_ = "https://router.example/v1/chat/completions";

function respond(...statuses: number[]) {
	const fetchMock = vi.fn(async () => {
		const status = statuses.shift() ?? 200;
		return new Response(status === 200 ? "{}" : '{"error":"payment required"}', {
			status,
			headers: status === 402 ? { "x-error-code": "PayAsYouGoNotEnabled" } : {},
		});
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function sentModels(fetchMock: ReturnType<typeof respond>): string[] {
	return fetchMock.mock.calls.map(
		(call) => JSON.parse((call as unknown as [string, RequestInit])[1].body as string).model
	);
}

const body = (model: string) => JSON.stringify({ model, messages: [], stream: true });

describe("fetchWithProviderFallback", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("retries a pinned-provider 402 on the bare model id", async () => {
		const fetchMock = respond(402, 200);
		const res = await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: body("zai-org/GLM-5.3-Flash:together"),
		});
		expect(res.status).toBe(200);
		expect(sentModels(fetchMock)).toEqual([
			"zai-org/GLM-5.3-Flash:together",
			"zai-org/GLM-5.3-Flash",
		]);
	});

	it("surfaces the retry's 402 when auto is refused too", async () => {
		const fetchMock = respond(402, 402);
		const res = await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: body("zai-org/GLM-5.3-Flash:together"),
		});
		expect(res.status).toBe(402);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	describe("provider dropped the model", () => {
		// the router's exact body for a model:provider pair it no longer routes
		const notSupported = (model: string, provider: string) =>
			JSON.stringify({
				error: {
					message: `The requested model '${model}' is not supported by provider '${provider}'.`,
					type: "invalid_request_error",
					param: "model",
					code: "model_not_supported",
				},
			});
		function respondBodies(...responses: Array<[number, string]>) {
			const fetchMock = vi.fn(async () => {
				const [status, text] = responses.shift() ?? [200, "{}"];
				return new Response(text, { status });
			});
			vi.stubGlobal("fetch", fetchMock);
			return fetchMock;
		}

		it("retries on the bare model id when the pinned provider no longer serves it", async () => {
			const fetchMock = respondBodies(
				[400, notSupported("moonshotai/Kimi-K3.1-Pro", "deepinfra")],
				[200, "{}"]
			);
			const res = await fetchWithProviderFallback(URL_, {
				method: "POST",
				body: body("moonshotai/Kimi-K3.1-Pro:deepinfra"),
			});
			expect(res.status).toBe(200);
			expect(sentModels(fetchMock)).toEqual([
				"moonshotai/Kimi-K3.1-Pro:deepinfra",
				"moonshotai/Kimi-K3.1-Pro",
			]);
		});

		it("leaves other 400s alone, with the body still readable", async () => {
			const fetchMock = respondBodies([400, '{"error":{"code":"context_length_exceeded"}}']);
			const res = await fetchWithProviderFallback(URL_, {
				method: "POST",
				body: body("moonshotai/Kimi-K3.1-Pro:deepinfra"),
			});
			expect(res.status).toBe(400);
			expect(await res.text()).toContain("context_length_exceeded");
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("does not retry an unpinned request", async () => {
			const fetchMock = respondBodies([400, notSupported("moonshotai/Kimi-K3.1-Pro", "auto")]);
			const res = await fetchWithProviderFallback(URL_, {
				method: "POST",
				body: body("moonshotai/Kimi-K3.1-Pro"),
			});
			expect(res.status).toBe(400);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("does not retry off HuggingChat", async () => {
			mocked.isHuggingChat = false;
			try {
				const fetchMock = respondBodies([400, notSupported("org/model", "deepinfra")]);
				const res = await fetchWithProviderFallback(URL_, {
					method: "POST",
					body: body("org/model:deepinfra"),
				});
				expect(res.status).toBe(400);
				expect(fetchMock).toHaveBeenCalledTimes(1);
			} finally {
				mocked.isHuggingChat = true;
			}
		});
	});

	describe("provider limits", () => {
		const model = { providerMaxTokens: { scaleway: 32768 } };
		const sentMaxTokens = (fetchMock: ReturnType<typeof respond>) =>
			fetchMock.mock.calls.map(
				(call) =>
					JSON.parse((call as unknown as [string, RequestInit])[1].body as string).max_tokens
			);
		const send = (modelId: string) =>
			fetchWithProviderFallback(
				URL_,
				{ method: "POST", body: JSON.stringify({ model: modelId, max_tokens: 49152 }) },
				model
			);

		it("caps max_tokens to the provider the model suffix names", async () => {
			const fetchMock = respond(200, 200, 200);
			await send("deepseek-ai/DeepSeek-V4.1-Flash-1017:novita");
			await send("deepseek-ai/DeepSeek-V4.1-Flash-1017:scaleway");
			await send("deepseek-ai/DeepSeek-V4.1-Flash-1017:fastest");
			expect(sentMaxTokens(fetchMock)).toEqual([49152, 32768, 32768]);
		});

		it("caps an unpinned request to the lowest limit, the router may pick any provider", async () => {
			const fetchMock = respond(200);
			await send("deepseek-ai/DeepSeek-V4.1-Flash-1017");
			expect(sentMaxTokens(fetchMock)).toEqual([32768]);
		});

		it("caps the retry, since auto may pick a provider with a lower limit", async () => {
			const fetchMock = respond(402, 200);
			await send("deepseek-ai/DeepSeek-V4.1-Flash-1017:novita");
			expect(sentMaxTokens(fetchMock)).toEqual([49152, 32768]);
		});

		it("leaves the body alone for a model without limits", async () => {
			const fetchMock = respond(200);
			const sentBody = JSON.stringify({ model: "a/b:scaleway", max_tokens: 49152 });
			await fetchWithProviderFallback(URL_, { method: "POST", body: sentBody });
			expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body).toBe(sentBody);
		});
	});

	describe("a default pin", () => {
		it.each([429, 502, 503, 504])("is retried on auto after a %i", async (status) => {
			const fetchMock = respond(status, 200);
			const res = await fetchWithProviderFallback(
				URL_,
				{ method: "POST", body: body("deepseek-ai/DeepSeek-V4.1-Flash-1017:novita") },
				{},
				{ defaultPin: true }
			);
			expect(res.status).toBe(200);
			expect(sentModels(fetchMock)).toEqual([
				"deepseek-ai/DeepSeek-V4.1-Flash-1017:novita",
				"deepseek-ai/DeepSeek-V4.1-Flash-1017",
			]);
		});

		it("is not retried after a 500, the model's own refusal repeats anywhere", async () => {
			const fetchMock = respond(500);
			await fetchWithProviderFallback(
				URL_,
				{ method: "POST", body: body("deepseek-ai/DeepSeek-V4.1-Flash-1017:novita") },
				{},
				{ defaultPin: true }
			);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});

		it("is the only pin retried when throttled, a provider someone picked is kept", async () => {
			const fetchMock = respond(429);
			const res = await fetchWithProviderFallback(URL_, {
				method: "POST",
				body: body("deepseek-ai/DeepSeek-V4.1-Flash-1017:novita"),
			});
			expect(res.status).toBe(429);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		});
	});

	it("does not retry an unpinned 402", async () => {
		const fetchMock = respond(402);
		const res = await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: body("zai-org/GLM-5.3-Flash"),
		});
		expect(res.status).toBe(402);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("does not retry outside HuggingChat, where colons belong to the model id", async () => {
		mocked.isHuggingChat = false;
		const fetchMock = respond(402, 200);
		const res = await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: body("llama3.2:70b"),
		});
		mocked.isHuggingChat = true;
		expect(res.status).toBe(402);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("does not retry other errors", async () => {
		const fetchMock = respond(500);
		const res = await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: body("zai-org/GLM-5.3-Flash:together"),
		});
		expect(res.status).toBe(500);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps the rest of the body", async () => {
		const fetchMock = respond(402, 200);
		await fetchWithProviderFallback(URL_, {
			method: "POST",
			body: JSON.stringify({ model: "a/b:together", messages: [{ role: "user", content: "hi" }] }),
		});
		const retried = JSON.parse(
			(fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body as string
		);
		expect(retried).toEqual({ model: "a/b", messages: [{ role: "user", content: "hi" }] });
	});
});

describe("upstreamErrorCode", () => {
	it("reads the SDK's lowercase header record", () => {
		expect(
			upstreamErrorCode({ status: 402, headers: { "x-error-code": "PrepaidCreditsRequired" } })
		).toBe("PrepaidCreditsRequired");
	});

	it("reads a Headers instance and a kept errorCode", () => {
		expect(
			upstreamErrorCode({ headers: new Headers({ "X-Error-Code": "PayAsYouGoNotEnabled" }) })
		).toBe("PayAsYouGoNotEnabled");
		expect(upstreamErrorCode({ errorCode: "BillingAccountProvisioning" })).toBe(
			"BillingAccountProvisioning"
		);
	});

	it("is undefined without a code", () => {
		expect(upstreamErrorCode(new Error("boom"))).toBeUndefined();
	});
});
