import { describe, expect, it } from "vitest";
import { createTurnSettlement } from "./turnSettlement";

describe("createTurnSettlement", () => {
	it("resolves immediately when no turn is active for the conversation", async () => {
		const settlement = createTurnSettlement();
		expect(settlement.hasActive("conv-1")).toBe(false);
		expect(settlement.hasWaiter("conv-1")).toBe(false);
		await expect(settlement.waitForSettled("conv-1")).resolves.toBe(true);
	});

	it("waits until a stopped turn finishes refreshing server message IDs", async () => {
		const settlement = createTurnSettlement();
		const turn = settlement.begin("conv-1");

		let currentLeafId = "client-temp-id";
		let observedLeafId: string | undefined;

		const followUp = settlement.waitForSettled("conv-1").then((settled) => {
			if (settled) observedLeafId = currentLeafId;
			return settled;
		});

		expect(settlement.hasActive("conv-1")).toBe(true);
		expect(settlement.hasWaiter("conv-1")).toBe(true);
		expect(observedLeafId).toBeUndefined();

		// Simulate post-stop conversation refresh replacing client UUID with server UUID
		currentLeafId = "server-canonical-id";
		turn.finish();

		await expect(followUp).resolves.toBe(true);
		expect(observedLeafId).toBe("server-canonical-id");
		expect(settlement.hasActive("conv-1")).toBe(false);
		expect(settlement.hasWaiter("conv-1")).toBe(false);
	});

	it("cancels waiting sends when cancelWaiters is called (e.g. second Stop or navigation)", async () => {
		const settlement = createTurnSettlement();
		const turn = settlement.begin("conv-1");

		const waiter = settlement.waitForSettled("conv-1");
		expect(settlement.hasWaiter("conv-1")).toBe(true);

		settlement.cancelWaiters("conv-1");

		await expect(waiter).resolves.toBe(false);
		expect(settlement.hasWaiter("conv-1")).toBe(false);
		expect(settlement.hasActive("conv-1")).toBe(true);

		turn.finish();
		expect(settlement.hasActive("conv-1")).toBe(false);
	});

	it("keeps a stop-request-only wait (no active turn) cancellable via cancelWaiters", async () => {
		const settlement = createTurnSettlement();
		let resolveStop!: () => void;
		const stopRequest = new Promise<void>((r) => {
			resolveStop = r;
		});

		// Reattached generation stopped: no active settlement handle, only a pending stop request.
		expect(settlement.hasActive("conv-1")).toBe(false);
		const waiter = settlement.waitForSettled("conv-1", stopRequest);
		expect(settlement.hasWaiter("conv-1")).toBe(true);

		// A second Stop click or navigation must cancel the waiting send.
		settlement.cancelWaiters("conv-1");
		await expect(waiter).resolves.toBe(false);
		expect(settlement.hasWaiter("conv-1")).toBe(false);

		resolveStop();
	});

	it("waits for a stop-request-only barrier to resolve when not cancelled", async () => {
		const settlement = createTurnSettlement();
		let resolveStop!: () => void;
		const stopRequest = new Promise<void>((r) => {
			resolveStop = r;
		});

		let proceeded = false;
		const waiter = settlement.waitForSettled("conv-1", stopRequest).then((settled) => {
			if (settled) proceeded = true;
			return settled;
		});

		expect(settlement.hasWaiter("conv-1")).toBe(true);
		await Promise.resolve();
		expect(proceeded).toBe(false);

		resolveStop();
		await expect(waiter).resolves.toBe(true);
		expect(proceeded).toBe(true);
		expect(settlement.hasWaiter("conv-1")).toBe(false);
	});

	it("settles cleanly if the pending barrier rejects", async () => {
		const settlement = createTurnSettlement();
		const failingStop = Promise.reject(new Error("network error"));

		await expect(settlement.waitForSettled("conv-1", failingStop)).resolves.toBe(true);
		expect(settlement.hasWaiter("conv-1")).toBe(false);
	});

	it("stays cancellable during the pending barrier phase after an active turn finishes", async () => {
		const settlement = createTurnSettlement();
		const turn = settlement.begin("conv-1");
		let resolveStop!: () => void;
		const stopRequest = new Promise<void>((r) => {
			resolveStop = r;
		});

		const waiter = settlement.waitForSettled("conv-1", stopRequest);
		expect(settlement.hasWaiter("conv-1")).toBe(true);

		turn.finish();
		await new Promise((r) => setTimeout(r, 0));
		// Still waiting on stopRequest
		expect(settlement.hasWaiter("conv-1")).toBe(true);

		settlement.cancelWaiters("conv-1");
		await expect(waiter).resolves.toBe(false);
		expect(settlement.hasWaiter("conv-1")).toBe(false);

		resolveStop();
	});

	it("preserves a synchronous attachment snapshot taken before awaiting settlement while resolving leaf ID after", async () => {
		const settlement = createTurnSettlement();
		const turn = settlement.begin("conv-1");

		let queuedFiles = ["queued.png"];
		let currentLeafId = "client-temp-id";
		let sentFiles: string[] | undefined;
		let resolvedLeafId: string | undefined;

		// Simulate ChatWindow.sendFixRequest() temporarily clearing attachments around onmessage()
		const sendWithSnapshot = async () => {
			const filesSnapshot = [...queuedFiles];
			const settled = await settlement.waitForSettled("conv-1");
			if (!settled) return false;
			sentFiles = filesSnapshot;
			resolvedLeafId = currentLeafId;
			return true;
		};

		const saved = queuedFiles;
		queuedFiles = [];
		let pendingSend!: Promise<boolean>;
		try {
			pendingSend = sendWithSnapshot();
		} finally {
			queuedFiles = saved;
		}

		// User's queued attachments are restored immediately, before settlement completes
		expect(queuedFiles).toEqual(["queued.png"]);

		currentLeafId = "server-canonical-id";
		turn.finish();

		await expect(pendingSend).resolves.toBe(true);
		expect(sentFiles).toEqual([]);
		expect(resolvedLeafId).toBe("server-canonical-id");
		expect(queuedFiles).toEqual(["queued.png"]);
	});

	it("keeps conversations independent", async () => {
		const settlement = createTurnSettlement();
		const turnA = settlement.begin("conv-a");

		await expect(settlement.waitForSettled("conv-b")).resolves.toBe(true);
		expect(settlement.hasActive("conv-a")).toBe(true);

		turnA.finish();
	});

	it("ignores a stale finish call after a newer turn has started", () => {
		const settlement = createTurnSettlement();
		const first = settlement.begin("conv-1");
		const second = settlement.begin("conv-1");

		first.finish();
		expect(settlement.hasActive("conv-1")).toBe(true);

		second.finish();
		expect(settlement.hasActive("conv-1")).toBe(false);
	});
});
