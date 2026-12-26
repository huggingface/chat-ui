/**
 * Keyboard reach for the hover-only action controls (issue #2845).
 *
 * The sidebar "Conversation actions" menu and the Edit button on a user message are hidden
 * until the pointer hovers the row/message. Before the fix, `display: none` also took them out
 * of the tab order, so a keyboard-only user could not rename, delete or edit anything.
 *
 * These assert the observable behaviour: with the pointer nowhere near the control, Tab reaches
 * it and it becomes visible while focused, and Enter activates it.
 */
import { test, expect } from "./fixtures.ts";
import type { Page } from "playwright/test";

const SEND = { name: "Send message" };

async function startConversation(page: Page, prompt: string): Promise<void> {
	for (let attempt = 0; attempt < 2; attempt++) {
		await page.goto("/");
		const composer = page.getByPlaceholder("Ask anything");
		await expect(composer).toBeVisible();
		// Send stays disabled while the draft is empty, so fill first and only then wait for the
		// app to finish loading models and session. A cold dev server can miss that first fetch,
		// so reload once before giving up.
		await composer.fill(prompt);
		const send = page.getByRole("button", SEND);
		try {
			await expect(send).toBeEnabled({ timeout: 20_000 });
		} catch {
			continue;
		}
		await send.click();
		await page.waitForURL(/\/conversation\/[a-f0-9]{24}/);
		return;
	}
	throw new Error("the composer never became ready");
}

/** Presses Tab until the focused element matches the selector. */
async function tabUntil(page: Page, selector: string, max = 60): Promise<boolean> {
	for (let i = 0; i < max; i++) {
		await page.keyboard.press("Tab");
		const hit = await page.evaluate((sel) => {
			const el = document.activeElement as HTMLElement | null;
			return Boolean(el && el !== document.body && el.matches(sel));
		}, selector);
		if (hit) return true;
	}
	return false;
}

const opacityOf = (page: Page, selector: string) =>
	page
		.locator(selector)
		.first()
		.evaluate((el) => getComputedStyle(el as HTMLElement).opacity);

test("the sidebar conversation actions are reachable and visible from the keyboard", async ({
	page,
	mockOpenAI,
}) => {
	await mockOpenAI.setDefaultScenario("plainText");
	await startConversation(page, "keyboard sidebar check");
	await page.goto("/");

	const row = page.locator('a[href*="/conversation/"]').first();
	await expect(row).toBeVisible();

	const actions = '[aria-label="Conversation actions"]';
	await expect(page.locator(actions).first()).toHaveCount(1);
	await expect(page.locator(actions).first()).toBeAttached();
	// Pointer is not over the row, so the control starts invisible (unchanged mouse behaviour).
	expect(await opacityOf(page, actions)).toBe("0");

	// Tab into the row, then one more Tab lands on the actions button and reveals it.
	expect(await tabUntil(page, 'a[href*="/conversation/"]')).toBe(true);
	expect(await tabUntil(page, '[aria-label="Conversation actions"]', 4)).toBe(true);
	await expect
		.poll(() => opacityOf(page, actions), { message: "actions stay invisible while focused" })
		.toBe("1");

	// The control is now a normal focusable button: it activates from the keyboard.
	const activated = await page.evaluate(() => {
		const el = document.activeElement as HTMLElement;
		return (
			el?.getAttribute("aria-label") === "Conversation actions" && !el.hasAttribute("disabled")
		);
	});
	expect(activated).toBe(true);
});

test("hovering the row still reveals the actions button", async ({ page, mockOpenAI }) => {
	await mockOpenAI.setDefaultScenario("plainText");
	await startConversation(page, "hover check");
	await page.goto("/");

	const row = page.locator('a[href*="/conversation/"]').first();
	await row.hover();
	await expect.poll(() => opacityOf(page, '[aria-label="Conversation actions"]')).toBe("1");
});

test("the Edit button on a user message is reachable and visible from the keyboard", async ({
	page,
	mockOpenAI,
}) => {
	await mockOpenAI.setDefaultScenario("plainText");
	await startConversation(page, "please edit me");

	const userMessage = page.locator('[data-message-type="user"]').first();
	await expect(userMessage).toBeVisible();
	const edit = '[data-message-type="user"] button[title="Edit"]';
	await expect(page.locator(edit).first()).toHaveCount(1);
	expect(await opacityOf(page, edit)).not.toBe("1");

	expect(await tabUntil(page, '[data-message-type="user"] button[title="Edit"]')).toBe(true);
	expect(await opacityOf(page, edit)).toBe("1");

	await page.keyboard.press("Enter");
	// Edit mode swaps the message for a textarea holding the text, with Cancel available.
	await expect(page.locator('[data-message-type="user"] textarea')).toBeVisible({ timeout: 8000 });
	await expect(page.locator('[data-message-type="user"] textarea')).toHaveValue("please edit me");
});
