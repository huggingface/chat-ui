import { describe, expect, it } from "vitest";
import { mergeAsyncGenerators } from "./mergeAsyncGenerators";

async function* values(...items: string[]): AsyncGenerator<string, string, undefined> {
	for (const item of items) {
		yield item;
	}
	return items.join(",");
}

describe("mergeAsyncGenerators", () => {
	it("yields values from every generator and returns their results in order", async () => {
		const seen: string[] = [];
		const merged = mergeAsyncGenerators([values("a", "b"), values("x")]);

		let step = await merged.next();
		while (!step.done) {
			seen.push(step.value);
			step = await merged.next();
		}

		expect(seen.sort()).toEqual(["a", "b", "x"]);
		expect(step.value).toEqual(["a,b", "x"]);
	});

	it("closes the remaining generators when the consumer stops early", async () => {
		let cleanedUp = false;
		async function* slow(): AsyncGenerator<string, void, undefined> {
			try {
				yield "first";
				await new Promise((resolve) => setTimeout(resolve, 10));
				yield "second";
			} finally {
				cleanedUp = true;
			}
		}

		for await (const value of mergeAsyncGenerators([slow(), values("x")])) {
			expect(value).toBeDefined();
			break;
		}

		expect(cleanedUp).toBe(true);
	});

	it("closes the remaining generators when one of them throws", async () => {
		let cleanedUp = false;
		async function* slow(): AsyncGenerator<string, void, undefined> {
			try {
				yield "first";
				await new Promise((resolve) => setTimeout(resolve, 10));
				yield "second";
			} finally {
				cleanedUp = true;
			}
		}
		async function* failing(): AsyncGenerator<string, void, undefined> {
			yield "before";
			throw new Error("boom");
		}

		await expect(async () => {
			for await (const value of mergeAsyncGenerators([slow(), failing()])) {
				expect(value).toBeDefined();
			}
		}).rejects.toThrow("boom");

		expect(cleanedUp).toBe(true);
	});
});
