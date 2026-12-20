import { describe, expect, it } from "vitest";
import { dropDuplicatePreprompt } from "./dropDuplicatePreprompt";
import type { EndpointMessage } from "./endpoints";

const msg = (from: EndpointMessage["from"], content: string): EndpointMessage =>
	({ from, content }) as EndpointMessage;

describe("dropDuplicatePreprompt", () => {
	it("drops the root system message when it repeats the conversation preprompt", () => {
		const messages = [
			msg("system", "Always reply in French."),
			msg("user", "Hello"),
			msg("assistant", "Bonjour"),
			msg("user", "Again"),
		];
		expect(dropDuplicatePreprompt(messages, "Always reply in French.")).toEqual(messages.slice(1));
	});

	it("ignores surrounding whitespace when comparing", () => {
		const messages = [msg("system", "Be brief.\n"), msg("user", "Hi")];
		expect(dropDuplicatePreprompt(messages, "  Be brief.")).toEqual(messages.slice(1));
	});

	it("keeps a leading system message that differs from the preprompt", () => {
		const messages = [msg("system", "Answer as a pirate."), msg("user", "Hi")];
		expect(dropDuplicatePreprompt(messages, "Be brief.")).toBe(messages);
	});

	it("keeps a leading system message when the conversation has no preprompt", () => {
		const messages = [msg("system", "Imported instructions."), msg("user", "Hi")];
		expect(dropDuplicatePreprompt(messages, "")).toBe(messages);
		expect(dropDuplicatePreprompt(messages, undefined)).toBe(messages);
	});

	it("leaves histories that do not start with a system message alone", () => {
		const messages = [msg("user", "Be brief."), msg("assistant", "Ok")];
		expect(dropDuplicatePreprompt(messages, "Be brief.")).toBe(messages);
		expect(dropDuplicatePreprompt([], "Be brief.")).toEqual([]);
	});
});
