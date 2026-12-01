import { Collection } from "mongodb";
import { expect, it, vi } from "vitest";

it("waits for the ML source uniqueness index before exposing the database", async () => {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const createIndex = Collection.prototype.createIndex;
	let sourceIndexCreation: Promise<string> | undefined;
	const spy = vi.spyOn(Collection.prototype, "createIndex").mockImplementation(function (
		this: Collection,
		keys,
		options
	) {
		if (this.collectionName === "mlSources" && options?.unique) {
			started.resolve();
			sourceIndexCreation = gate.promise.then(() => createIndex.call(this, keys, options));
			return sourceIndexCreation;
		}
		return createIndex.call(this, keys, options);
	});

	const { getCollectionsEarly } = await import("./database");
	const collections = getCollectionsEarly();
	try {
		await started.promise;
		const result = await Promise.race([
			collections.then(() => "ready"),
			new Promise((resolve) => setImmediate(() => resolve("waiting"))),
		]);
		expect(result).toBe("waiting");
	} finally {
		gate.resolve();
		spy.mockRestore();
		await sourceIndexCreation;
		await collections;
	}

	const indexes = await (await collections).mlSources.listIndexes().toArray();
	expect(indexes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ unique: true, key: { conversationId: 1, url: 1 } }),
		])
	);
});
