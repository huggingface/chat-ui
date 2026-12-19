import { expect, test, vi } from "vitest";
import { reconcileStoppedTurn } from "./stoppedTurn";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => (resolve = done));
	return { promise, resolve };
}

test("keeps the stopped conversation blocked through the server snapshot refresh", async () => {
	const stop = deferred();
	const terminal = deferred();
	const snapshot = deferred();
	const requests = new Map([["a", stop.promise]]);
	const waitForTerminal = vi.fn(() => terminal.promise);
	const refresh = vi.fn(() => snapshot.promise);
	const reattach = vi.fn(() => expect(requests.has("a")).toBe(false));
	const done = reconcileStoppedTurn(requests, "a", {
		currentConversation: () => "a",
		waitForTerminal,
		refresh,
		reattach,
	});
	expect(requests.has("a")).toBe(true);
	expect(waitForTerminal).not.toHaveBeenCalled();
	stop.resolve();
	await vi.waitFor(() => expect(waitForTerminal).toHaveBeenCalledWith("a"));
	expect(requests.has("a")).toBe(true);
	terminal.resolve();
	await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
	expect(requests.has("a")).toBe(true);
	expect(reattach).not.toHaveBeenCalled();
	snapshot.resolve();
	await done;
	expect(reattach).toHaveBeenCalledOnce();
	expect(requests.has("a")).toBe(false);
});

test("switching conversations does not block or refresh the destination", async () => {
	const stop = deferred();
	const requests = new Map([["a", stop.promise]]);
	const waitForTerminal = vi.fn(async () => {});
	const refresh = vi.fn(async () => {});
	let current = "a";
	const done = reconcileStoppedTurn(requests, "a", {
		currentConversation: () => current,
		waitForTerminal,
		refresh,
		reattach: vi.fn(),
	});
	current = "b";
	expect(requests.has("b")).toBe(false);
	stop.resolve();
	await done;
	expect(waitForTerminal).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
	expect(requests.has("a")).toBe(false);
});

test("does not refresh a different conversation after the terminal poll", async () => {
	const terminal = deferred();
	const requests = new Map([["a", Promise.resolve()]]);
	let current = "a";
	const waitForTerminal = vi.fn(() => terminal.promise);
	const refresh = vi.fn(async () => {});
	const done = reconcileStoppedTurn(requests, "a", {
		currentConversation: () => current,
		waitForTerminal,
		refresh,
		reattach: vi.fn(),
	});
	await vi.waitFor(() => expect(waitForTerminal).toHaveBeenCalledOnce());
	current = "b";
	terminal.resolve();
	await done;
	expect(refresh).not.toHaveBeenCalled();
	expect(requests.has("a")).toBe(false);
});

test("a failed stop request still reconciles the server snapshot", async () => {
	const requests = new Map([["a", Promise.reject(new Error("offline"))]]);
	const waitForTerminal = vi.fn(async () => {});
	const refresh = vi.fn(async () => {});
	await reconcileStoppedTurn(requests, "a", {
		currentConversation: () => "a",
		waitForTerminal,
		refresh,
		reattach: vi.fn(),
	});
	expect(waitForTerminal).toHaveBeenCalledWith("a");
	expect(refresh).toHaveBeenCalledOnce();
	expect(requests.has("a")).toBe(false);
});

test("navigation during refresh does not subscribe to the destination", async () => {
	const requests = new Map([["a", Promise.resolve()]]);
	let current = "a";
	const reattach = vi.fn();
	await reconcileStoppedTurn(requests, "a", {
		currentConversation: () => current,
		waitForTerminal: async () => {},
		refresh: async () => {
			current = "b";
		},
		reattach,
	});
	expect(reattach).not.toHaveBeenCalled();
	expect(requests.has("a")).toBe(false);
});
