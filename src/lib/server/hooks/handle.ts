import type { Handle, RequestEvent } from "@sveltejs/kit";
import { collections } from "$lib/server/database";
import { base } from "$app/paths";
import { dev } from "$app/environment";
import {
	authenticateRequest,
	loginEnabled,
	refreshSessionCookie,
	triggerOauthFlow,
} from "$lib/server/auth";
import { ERROR_MESSAGES } from "$lib/stores/errors";
import { addWeeks } from "date-fns";
import { logger } from "$lib/server/logger";
import { adminTokenManager } from "$lib/server/adminToken";
import { isHostLocalhost } from "$lib/server/isURLLocal";
import { runWithRequestContext, updateRequestContext } from "$lib/server/requestContext";
import { config, ready } from "$lib/server/config";
import { isSlackConversationMutation } from "$lib/server/slack/readOnly";
import { parseRequestOrigin } from "./origin";

type HandleInput = Parameters<Handle>[0];

function getClientAddressSafe(event: RequestEvent): string | undefined {
	try {
		return event.getClientAddress();
	} catch {
		return undefined;
	}
}

export async function handleRequest({ event, resolve }: HandleInput): Promise<Response> {
	// Generate a unique request ID for this request
	const requestId = crypto.randomUUID();

	// Run the entire request handling within the request context
	return runWithRequestContext(
		async () => {
			await ready.then(() => {
				config.checkForUpdates();
			});

			// the hub authenticates with the automation's secret, a session cookie means nothing here
			if (event.route.id === "/api/v2/ml-automations/[id]/webhook") {
				event.locals.sessionId = "";
				event.locals.isAdmin = false;
				return resolve(event);
			}

			// Slack viewer routes have their own OIDC identity and per-thread authorization.
			// Do not turn a Slack browser session into a HuggingChat user session.
			if (event.url.pathname.startsWith(`${base}/slack/view/`)) {
				const resolved = await resolve(event);
				const response = new Response(resolved.body, {
					status: resolved.status,
					statusText: resolved.statusText,
					headers: resolved.headers,
				});
				response.headers.set("Cache-Control", "private, no-store");
				response.headers.set("Referrer-Policy", "no-referrer");
				response.headers.set("X-Content-Type-Options", "nosniff");
				response.headers.set("X-Frame-Options", "DENY");
				response.headers.set(
					"Content-Security-Policy",
					"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
				);
				return response;
			}

			logger.debug(
				{
					locals: event.locals,
					url: event.url.pathname,
					params: event.params,
					request: event.request,
				},
				"Request received"
			);

			function errorResponse(status: number, message: string) {
				const sendJson =
					event.request.headers.get("accept")?.includes("application/json") ||
					event.request.headers.get("content-type")?.includes("application/json");
				return new Response(sendJson ? JSON.stringify({ error: message, message }) : message, {
					status,
					headers: {
						"content-type": sendJson ? "application/json" : "text/plain",
					},
				});
			}

			// Reject URI paths with invalid percent-encoding (e.g. overlong UTF-8
			// like %c0%af used by path-traversal scanners) before any further
			// processing. SvelteKit only turns these into a 400 inside resolve();
			// the OAuth redirect logic below runs earlier and must not see them.
			let decodedPathname: string;
			try {
				decodedPathname = decodeURIComponent(event.url.pathname);
			} catch {
				return errorResponse(400, "Malformed URI");
			}

			// A backslash in the decoded path is never legitimate here. The WHATWG URL
			// parser treats "\" as a path separator, so an encoded "%5C" lets a route
			// param escape its intended path (e.g. /chat/conversations/..%5C..). Reject
			// it before any routing or server-side fetch can act on the traversal.
			if (decodedPathname.includes("\\")) {
				return errorResponse(400, "Malformed URI");
			}

			if (event.route.id === "/admin" || event.route.id?.startsWith("/admin/")) {
				const ADMIN_SECRET = config.ADMIN_API_SECRET || config.PARQUET_EXPORT_SECRET;

				if (!ADMIN_SECRET) {
					return errorResponse(500, "Admin API is not configured");
				}

				if (event.request.headers.get("Authorization") !== `Bearer ${ADMIN_SECRET}`) {
					return errorResponse(401, "Unauthorized");
				}
			}

			const isApi = event.url.pathname.startsWith(`${base}/api/`);
			const auth = await authenticateRequest(
				event.request.headers,
				event.cookies,
				event.url,
				isApi
			);

			event.locals.sessionId = auth.sessionId;

			// Adding the Slack app needs only Slack's consent; each person connects HF later.
			const slackInstall = [
				"/slack/install",
				"/slack/install/callback",
				"/slack/installed",
				"/slack/installed/__data.json",
			].includes(event.url.pathname.slice(base.length));
			if (
				loginEnabled &&
				!auth.user &&
				!slackInstall &&
				!event.url.pathname.startsWith(`${base}/.well-known/`)
			) {
				if (config.AUTOMATIC_LOGIN === "true") {
					// AUTOMATIC_LOGIN: always redirect to OAuth flow (unless already on login or healthcheck pages)
					if (
						!event.url.pathname.startsWith(`${base}/login`) &&
						!event.url.pathname.startsWith(`${base}/healthcheck`)
					) {
						// To get the same CSRF token after callback
						refreshSessionCookie(event.cookies, auth.secretSessionId);
						return await triggerOauthFlow(event);
					}
				} else {
					// Redirect to OAuth flow unless on the authorized pages (home, shared conversation, login, healthcheck, model thumbnails)
					if (
						event.url.pathname !== `${base}/` &&
						event.url.pathname !== `${base}` &&
						!event.url.pathname.startsWith(`${base}/login`) &&
						!event.url.pathname.startsWith(`${base}/login/callback`) &&
						!event.url.pathname.startsWith(`${base}/healthcheck`) &&
						!event.url.pathname.startsWith(`${base}/r/`) &&
						!event.url.pathname.startsWith(`${base}/conversation/`) &&
						!event.url.pathname.startsWith(`${base}/models/`) &&
						!event.url.pathname.startsWith(`${base}/api`)
					) {
						refreshSessionCookie(event.cookies, auth.secretSessionId);
						return triggerOauthFlow(event);
					}
				}
			}

			event.locals.user = auth.user || undefined;
			event.locals.token = auth.token;

			// Update request context with user after authentication
			if (auth.user?.username) {
				updateRequestContext({ user: auth.user.username });
			}

			event.locals.isAdmin =
				event.locals.user?.isAdmin || adminTokenManager.isAdmin(event.locals.sessionId);

			// CSRF protection
			const requestContentType = event.request.headers.get("content-type")?.split(";")[0] ?? "";
			/** https://developer.mozilla.org/en-US/docs/Web/HTML/Element/form#attr-enctype */
			const nativeFormContentTypes = [
				"multipart/form-data",
				"application/x-www-form-urlencoded",
				"text/plain",
			];

			if (event.request.method === "POST") {
				if (nativeFormContentTypes.includes(requestContentType)) {
					const origin = event.request.headers.get("origin");

					if (!origin) {
						return errorResponse(403, "Non-JSON form requests need to have an origin");
					}

					const validOrigins = [
						new URL(event.request.url).host,
						...(config.PUBLIC_ORIGIN ? [new URL(config.PUBLIC_ORIGIN).host] : []),
					];

					const parsedOrigin = parseRequestOrigin(origin);
					if (!parsedOrigin || !validOrigins.includes(parsedOrigin.host)) {
						return errorResponse(403, "Invalid referer for POST request");
					}
				}
			}

			if (
				event.request.method === "POST" ||
				event.url.pathname.startsWith(`${base}/login`) ||
				event.url.pathname.startsWith(`${base}/login/callback`)
			) {
				// if the request is a POST request or login-related we refresh the cookie
				refreshSessionCookie(event.cookies, auth.secretSessionId);

				await collections.sessions.updateOne(
					{ sessionId: auth.sessionId },
					{ $set: { updatedAt: new Date(), expiresAt: addWeeks(new Date(), 2) } }
				);
			}

			if (
				loginEnabled &&
				!event.locals.user &&
				!event.url.pathname.startsWith(`${base}/login`) &&
				!event.url.pathname.startsWith(`${base}/admin`) &&
				!event.url.pathname.startsWith(`${base}/settings`) &&
				!["GET", "OPTIONS", "HEAD"].includes(event.request.method)
			) {
				return errorResponse(401, ERROR_MESSAGES.authOnly);
			}

			// Slack's trusted runner calls generation directly; browser/API callers are view-only.
			const managedBy = await isSlackConversationMutation(
				event.request.method,
				event.route.id,
				event.params.id,
				event.locals
			);
			if (managedBy) {
				return errorResponse(
					403,
					managedBy === "automation"
						? "This session was started by an automation and runs on its own."
						: "This session is managed in Slack. Continue in its Slack thread."
				);
			}

			let replaced = false;

			const response = await resolve(event, {
				transformPageChunk: (chunk) => {
					// For some reason, Sveltekit doesn't let us load env variables from .env in the app.html template
					if (replaced || !chunk.html.includes("%gaId%")) {
						return chunk.html;
					}
					replaced = true;

					return chunk.html.replace(
						"%gaId%",
						event.url.pathname.startsWith(`${base}/slack/`) ? "" : config.PUBLIC_GOOGLE_ANALYTICS_ID
					);
				},
				filterSerializedResponseHeaders: (header) => {
					return header.includes("content-type");
				},
			});

			// Update request context with status code
			updateRequestContext({ statusCode: response.status });

			// SvelteKit also emits these preload hints as tags in the HTML. Large
			// dependency graphs can make the duplicate Link header exceed a reverse
			// proxy's response-header buffer, turning otherwise valid pages into 502s.
			// Leave headroom for cookies and other headers; preserve non-HTML links.
			if (
				response.headers.get("content-type")?.includes("text/html") &&
				Buffer.byteLength(response.headers.get("link") ?? "", "utf8") > 2048
			) {
				response.headers.delete("link");
			}

			// Add CSP header to control iframe embedding
			// Always allow huggingface.co; when ALLOW_IFRAME=true, allow all domains
			if (config.ALLOW_IFRAME !== "true") {
				response.headers.append(
					"Content-Security-Policy",
					"frame-ancestors https://huggingface.co;"
				);
			}

			if (
				event.url.pathname.startsWith(`${base}/login/callback`) ||
				event.url.pathname.startsWith(`${base}/login`)
			) {
				response.headers.append("Cache-Control", "no-store");
			}

			if (event.url.pathname.startsWith(`${base}/api/`)) {
				// get origin from the request
				const requestOrigin = event.request.headers.get("origin");
				const parsedRequestOrigin = parseRequestOrigin(requestOrigin);

				// get origin from the config if its defined
				let allowedOrigin = config.PUBLIC_ORIGIN ? new URL(config.PUBLIC_ORIGIN).origin : undefined;

				if (
					dev || // if we're in dev mode
					!requestOrigin || // or the origin is null (SSR)
					(parsedRequestOrigin !== undefined && isHostLocalhost(parsedRequestOrigin.hostname)) // or the origin is localhost
				) {
					allowedOrigin = "*"; // allow all origins
				} else if (allowedOrigin === requestOrigin) {
					allowedOrigin = requestOrigin; // echo back the caller
				}

				if (allowedOrigin) {
					response.headers.set("Access-Control-Allow-Origin", allowedOrigin);
					response.headers.set(
						"Access-Control-Allow-Methods",
						"GET, POST, PUT, PATCH, DELETE, OPTIONS"
					);
					response.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
				}
			}

			logger.info("Request completed");

			return response;
		},
		{ requestId, url: event.url.pathname, ip: getClientAddressSafe(event) }
	);
}
