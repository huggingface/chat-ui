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
