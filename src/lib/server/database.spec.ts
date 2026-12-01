import { Collection, ObjectId } from "mongodb";
import { expect, it, vi } from "vitest";

it("exposes the database but delays ML source writes until their unique index exists", async () => {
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
	const bulkWrite = vi.spyOn(Collection.prototype, "bulkWrite");

	const { getCollectionsEarly } = await import("./database");
	const { recordSources } = await import("./mlRegistry/sources");
	const collections = getCollectionsEarly();
	const conversationId = new ObjectId();
	let write: Promise<void> | undefined;
	try {
		await started.promise;
		await collections;
		write = recordSources(conversationId, "reader-1", [
			{
				url: "https://example.invalid/source",
				group: "example.invalid",
				kind: "web",
				opened: true,
			},
		]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(bulkWrite).not.toHaveBeenCalled();
	} finally {
		gate.resolve();
		spy.mockRestore();
		bulkWrite.mockRestore();
		await sourceIndexCreation;
		await write;
	}

	const { mlSources } = await collections;
	const indexes = await mlSources.listIndexes().toArray();
	expect(await mlSources.countDocuments({ conversationId })).toBe(1);
	expect(indexes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ unique: true, key: { conversationId: 1, url: 1 } }),
		])
	);
});
