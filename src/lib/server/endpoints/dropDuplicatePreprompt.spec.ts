import { describe, expect, it } from "vitest";
import { isStoredPrepromptCopy, isStoredPrepromptCopyOfResolved } from "./dropDuplicatePreprompt";
import { ARTIFACTS_SYSTEM_PROMPT } from "$lib/server/textGeneration/artifacts";

describe("isStoredPrepromptCopy", () => {
	it("recognises the root system message that repeats the conversation preprompt", () => {
		expect(isStoredPrepromptCopy("Always reply in French.", "Always reply in French.")).toBe(true);
		expect(isStoredPrepromptCopy("Be brief.\n", "  Be brief.")).toBe(true);
	});

	it("rejects a system message that says something else", () => {
		expect(isStoredPrepromptCopy("Answer as a pirate.", "Be brief.")).toBe(false);
	});

	it("rejects everything when the conversation has no preprompt", () => {
		expect(isStoredPrepromptCopy("Imported instructions.", "")).toBe(false);
		expect(isStoredPrepromptCopy("Imported instructions.", undefined)).toBe(false);
		expect(isStoredPrepromptCopy("", "")).toBe(false);
	});
});

describe("isStoredPrepromptCopyOfResolved", () => {
	it("recognises the copy against the plain resolved preprompt", () => {
		expect(isStoredPrepromptCopyOfResolved("Be brief.", "Be brief.")).toBe(true);
	});

	it("recognises the copy when the artifacts instructions follow the preprompt", () => {
		expect(
			isStoredPrepromptCopyOfResolved("Be brief.", "Be brief.\n\n" + ARTIFACTS_SYSTEM_PROMPT)
		).toBe(true);
	});

	it("rejects a different system message, with or without artifacts", () => {
		expect(isStoredPrepromptCopyOfResolved("Answer as a pirate.", "Be brief.")).toBe(false);
		expect(
			isStoredPrepromptCopyOfResolved(
				"Answer as a pirate.",
				"Be brief.\n\n" + ARTIFACTS_SYSTEM_PROMPT
			)
		).toBe(false);
		expect(isStoredPrepromptCopyOfResolved("", "Be brief.")).toBe(false);
	});
});
