export interface TurnSettlementHandle {
	finish(): void;
}

export interface TurnSettlement {
	/**
	 * Register an active turn for `convId`. Call `finish()` once its
	 * post-stream refresh has synced canonical server messages into local state.
	 */
	begin(convId: string): TurnSettlementHandle;
	/** True while a turn for `convId` has not yet finished settling. */
	hasActive(convId: string): boolean;
	/**
	 * Wait for any currently settling turn in `convId` (and an optional
	 * `pendingBarrier`, such as an in-flight stop request for a reattached run)
	 * to finish. Resolves to `true` once settled, or `false` if cancelled
	 * before settling.
	 */
	waitForSettled(convId: string, pendingBarrier?: Promise<unknown>): Promise<boolean>;
	/** True while at least one follow-up send is waiting for `convId` to settle. */
	hasWaiter(convId: string): boolean;
	/** Cancel all sends waiting for `convId` to settle. */
	cancelWaiters(convId: string): void;
}

interface ActiveTurn {
	promise: Promise<void>;
	resolve: () => void;
}

export function createTurnSettlement(): TurnSettlement {
	const activeTurns = new Map<string, ActiveTurn>();
	const waiters = new Map<string, Set<() => void>>();

	async function awaitCancellable(convId: string, promise: Promise<unknown>): Promise<boolean> {
		let cancelled = false;
		let cancelFn!: () => void;
		const cancelPromise = new Promise<void>((resolve) => {
			cancelFn = () => {
				cancelled = true;
				resolve();
			};
		});

		let convWaiters = waiters.get(convId);
		if (!convWaiters) {
			convWaiters = new Set();
			waiters.set(convId, convWaiters);
		}
		convWaiters.add(cancelFn);

		try {
			await Promise.race([promise.catch(() => {}), cancelPromise]);
		} finally {
			convWaiters.delete(cancelFn);
			if (convWaiters.size === 0 && waiters.get(convId) === convWaiters) {
				waiters.delete(convId);
			}
		}

		return !cancelled;
	}

	return {
		begin(convId: string): TurnSettlementHandle {
			let resolve!: () => void;
			const promise = new Promise<void>((r) => {
				resolve = r;
			});
			const entry: ActiveTurn = { promise, resolve };
			activeTurns.set(convId, entry);

			let finished = false;
			return {
				finish() {
					if (finished) return;
					finished = true;
					if (activeTurns.get(convId) === entry) {
						activeTurns.delete(convId);
					}
					entry.resolve();
				},
			};
		},

		hasActive(convId: string): boolean {
			return activeTurns.has(convId);
		},

		async waitForSettled(convId: string, pendingBarrier?: Promise<unknown>): Promise<boolean> {
			while (activeTurns.has(convId)) {
				const active = activeTurns.get(convId);
				if (!active) break;
				if (!(await awaitCancellable(convId, active.promise))) return false;
			}
			if (pendingBarrier) {
				if (!(await awaitCancellable(convId, pendingBarrier))) return false;
				while (activeTurns.has(convId)) {
					const active = activeTurns.get(convId);
					if (!active) break;
					if (!(await awaitCancellable(convId, active.promise))) return false;
				}
			}
			return true;
		},

		hasWaiter(convId: string): boolean {
			return (waiters.get(convId)?.size ?? 0) > 0;
		},

		cancelWaiters(convId: string): void {
			const convWaiters = waiters.get(convId);
			if (!convWaiters) return;
			waiters.delete(convId);
			for (const cancel of convWaiters) {
				cancel();
			}
		},
	};
}
