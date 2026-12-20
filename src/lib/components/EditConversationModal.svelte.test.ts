import { describe, expect, it, vi } from "vitest";
import { userEvent } from "@vitest/browser/context";
import { renderWithApp } from "$lib/components/__tests__/renderWithApp";
import EditConversationModal from "./EditConversationModal.svelte";

const LONG_TITLE =
	"Garden club planning: spring meeting agenda, seed swap volunteers, budget review and follow-ups from March";

function mount(title = "Old title") {
	const onsave = vi.fn();
	renderWithApp(EditConversationModal, { open: true, title, onsave });
	const input = document.querySelector<HTMLInputElement>("#conv-title") as HTMLInputElement;
	const save = [...document.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === "Save"
	) as HTMLButtonElement;
	return { onsave, input, save };
}

async function setTitle(input: HTMLInputElement, value: string) {
	await userEvent.fill(input, value);
}

describe("EditConversationModal title length", () => {
	it("keeps the dialog open and explains the limit for a title over 100 characters", async () => {
		expect(LONG_TITLE.length).toBeGreaterThan(100);
		const { onsave, input, save } = mount();
		await setTitle(input, LONG_TITLE);

		expect(save.disabled).toBe(true);
		expect(document.querySelector("#conv-title-error")?.textContent).toContain(
			"Title must be 100 characters or fewer"
		);

		await userEvent.type(input, "{Enter}");

		expect(onsave).not.toHaveBeenCalled();
		expect(document.querySelector("#conv-title")).not.toBeNull();
		expect(input.value).toBe(LONG_TITLE);
	});

	it("saves a title of exactly 100 characters", async () => {
		const title = "a".repeat(100);
		const { onsave, input, save } = mount();
		await setTitle(input, title);

		expect(save.disabled).toBe(false);
		expect(document.querySelector("#conv-title-error")).toBeNull();
		await userEvent.click(save);

		expect(onsave).toHaveBeenCalledWith({ title });
	});

	it("saves a shorter title after trimming it", async () => {
		const { onsave, input, save } = mount();
		await setTitle(input, "  New title  ");
		await userEvent.click(save);

		expect(onsave).toHaveBeenCalledWith({ title: "New title" });
	});
});
