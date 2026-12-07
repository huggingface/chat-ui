import { base } from "$app/paths";

export async function load({ params, parent, fetch }) {
	// Encode each segment of the (decoded) model id so an encoded separator in the
	// route param cannot escape /api/v2/models/ and reach an arbitrary upstream path.
	const encodedModel = params.model.split("/").map(encodeURIComponent).join("/");
	await fetch(`${base}/api/v2/models/${encodedModel}/subscribe`, {
		method: "POST",
	});

	return {
		settings: await parent().then((data) => ({
			...data.settings,
			activeModel: params.model,
		})),
	};
}
