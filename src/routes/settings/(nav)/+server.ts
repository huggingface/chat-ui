import { saveUserSettings } from "$lib/server/settingsUpdate";

export async function POST({ request, locals }) {
	const body = await request.json();

	await saveUserSettings(locals, body);
	// return ok response
	return new Response();
}
