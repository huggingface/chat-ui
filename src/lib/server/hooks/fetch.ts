import type { HandleFetch } from "@sveltejs/kit";
import { base } from "$app/paths";
import { isHostLocalhost } from "$lib/server/isURLLocal";

type HandleFetchInput = Parameters<HandleFetch>[0];

export async function handleFetchRequest({
	event,
	request,
	fetch,
}: HandleFetchInput): Promise<Response> {
	// Defense in depth against route-param path traversal (HackerOne #4278955 /
	// #4279006): a server-side fetch built from a decoded route param can be made
	// to escape "${base}/" (e.g. via an encoded backslash) and reach an arbitrary
	// same-origin upstream path. Legitimate internal calls stay under "${base}/"
	// (typically "${base}/api/..."). When an outgoing request to our own origin
	// escapes that prefix, strip the cookie and disable redirect following so the
	// forged request cannot carry the user's session or be bounced onward.
	const requestUrl = new URL(request.url);
	const isSameOrigin = requestUrl.origin === event.url.origin;
	if (isSameOrigin) {
		let decodedPath: string | undefined;
		try {
			decodedPath = decodeURIComponent(requestUrl.pathname);
		} catch {
			decodedPath = undefined;
		}
		const escapesBase =
			decodedPath === undefined ||
			decodedPath.includes("\\") ||
			(base ? decodedPath !== base && !decodedPath.startsWith(`${base}/`) : false);
		if (escapesBase) {
			const headers = new Headers(request.headers);
			headers.delete("cookie");
			return fetch(new Request(request, { headers, redirect: "manual" }));
		}
	}

	if (isHostLocalhost(requestUrl.hostname)) {
		const cookieHeader = event.request.headers.get("cookie");
		if (cookieHeader) {
			const headers = new Headers(request.headers);
			headers.set("cookie", cookieHeader);

			return fetch(new Request(request, { headers }));
		}
	}

	return fetch(request);
}
