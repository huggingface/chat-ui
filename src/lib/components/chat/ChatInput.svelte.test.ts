import { afterEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import { error } from "$lib/stores/errors";
import ChatInput from "./ChatInput.svelte";

vi.mock("$env/dynamic/public", () => ({ env: {} }));

describe("ChatInput file picker", () => {
	afterEach(() => error.set(undefined));

	it("rejects an oversized file before sending and keeps the draft", () => {
		const draft = "Please summarize these meeting notes.";
		const { container } = renderWithApp(ChatInput, {
			mimeTypes: ["text/plain"],
			value: draft,
		});
		const input = container.querySelector<HTMLInputElement>('input[type="file"]');
		if (!input) throw new Error("Attachment input is missing");
		const selection = new DataTransfer();
		selection.items.add(
			new File([new Uint8Array(10 * 1024 * 1024 + 1)], "notes.txt", { type: "text/plain" })
		);
		input.files = selection.files;
		input.dispatchEvent(new Event("change", { bubbles: true }));

		expect(get(error)).toBe("Some file is too big. (10MB max)");
		expect(input.files).toHaveLength(0);
		expect(container.querySelector("textarea")?.value).toBe(draft);
	});
});
