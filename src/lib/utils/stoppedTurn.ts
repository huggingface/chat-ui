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
	}: {
		currentConversation: () => string;
		waitForTerminal: (id: string) => Promise<void>;
		refresh: () => Promise<void>;
	}
): Promise<void> {
	const request = requests.get(id);
	if (!request) return;
	try {
		await request.catch(() => {});
		if (currentConversation() !== id) return;
		await waitForTerminal(id);
		if (currentConversation() === id) await refresh();
	} finally {
		if (requests.get(id) === request) requests.delete(id);
	}
}
