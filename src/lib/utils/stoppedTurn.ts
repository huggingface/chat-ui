/**
 * Keep a conversation's send gate held until the stop marker and canonical
 * message snapshot have been reconciled. The optimistic IDs are not valid
 * parents for a new request.
 */
export async function reconcileStoppedTurn(
	requests: Map<string, Promise<void>>,
	id: string,
	{
		currentConversation,
		waitForTerminal,
		refresh,
		reattach,
	}: {
		currentConversation: () => string;
		waitForTerminal: (id: string) => Promise<void>;
		refresh: () => Promise<void>;
		reattach: () => void;
	}
): Promise<void> {
	const request = requests.get(id);
	if (!request) return;
	try {
		await request.catch(() => {});
		if (currentConversation() !== id) return;
		await waitForTerminal(id);
		if (currentConversation() !== id) return;
		await refresh();
	} finally {
		if (requests.get(id) === request) requests.delete(id);
	}
	// The snapshot sync skipped reattachment while the gate was held. A bounded
	// poll may still have returned a live turn, so check again after release.
	if (currentConversation() === id && !requests.has(id)) reattach();
}
