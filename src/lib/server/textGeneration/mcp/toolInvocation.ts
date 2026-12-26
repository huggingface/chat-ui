import { randomUUID } from "crypto";
import { logger } from "../../logger";
import type { MessageUpdate } from "$lib/types/MessageUpdate";
import { MessageToolUpdateType, MessageUpdateType } from "$lib/types/MessageUpdate";
import { ToolResultStatus } from "$lib/types/Tool";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { McpToolMapping } from "$lib/server/mcp/tools";
import type { McpServerConfig } from "$lib/server/mcp/httpClient";
import type { McpClientKind } from "$lib/server/mcp/client";
import {
	callMcpTool,
	getMcpToolTimeoutMs,
	type McpToolTextResponse,
} from "$lib/server/mcp/httpClient";
import { getClient } from "$lib/server/mcp/clientPool";
import type { BuiltinTool } from "../builtinTools/types";
import { withJobFailedNote } from "../builtinTools/jobCheckPrompt";
import { openDurableElicitation, type ElicitationSink } from "$lib/server/mcp/elicitation";
import { turnAwaitingInput } from "$lib/server/generation/turnState";
import { slimToolOutput } from "$lib/server/generation/compressUpdates";
import { offloadImageBlocks } from "$lib/server/files/toolImages";
import { attachFileRefsToArgs, type FileRefResolver } from "./fileRefs";
import type { ResolvedVirtualFileRef, VirtualFileExpander } from "$lib/server/mlFiles/expand";
import type { ToolCallGuard } from "./toolGuard";
import { toolImageBlocks, type ToolImageSource } from "../utils/toolImages";
import type { Client } from "@modelcontextprotocol/client";
import type { ObjectId } from "mongodb";

export type Primitive = string | number | boolean;

export type ToolRun = {
	name: string;
	parameters: Record<string, Primitive>;
	output: string;
};

export interface NormalizedToolCall {
	id: string;
	name: string;
	arguments: string;
	/** set by the live loop when `id` is derived from it, so replay derives the same id */
	uuid?: string;
	/** the provider-issued id when `id` was replaced, persisted as originalId */
	providerId?: string;
}

/**
 * Rewrites a call's arguments for policy the server can only read from the
 * arguments (see mcp/hubBilling.ts). Returning the same object means no change.
 */
export type ToolArgsRewrite = (call: {
	serverUrl: string;
	tool: string;
	args: Record<string, unknown>;
}) => Record<string, unknown>;

/**
 * The calls with `rewrite` applied to each one bound for an MCP server.
 *
 * Applied to the calls themselves, ahead of everything that reads them — the
 * assistant tool_calls message the model sees next round, the `argumentsRaw`
 * the Call update persists and replay prefers, the guards, the dispatch — so no
 * consumer describes arguments the server never received. A call the rewrite
 * leaves alone keeps its argument string byte for byte; undecodable arguments
 * are left for the executor to refuse.
 */
export function withRewrittenArguments(
	calls: NormalizedToolCall[],
	{
		mapping,
		servers,
		builtinTools,
		parseArgs,
		rewrite,
	}: Pick<ExecuteToolCallsParams, "mapping" | "servers" | "builtinTools" | "parseArgs"> & {
		rewrite: ToolArgsRewrite;
	}
): NormalizedToolCall[] {
	const serverLookup = serverMap(servers);
	const builtinNames = new Set((builtinTools ?? []).map((tool) => tool.name));
	return calls.map((call) => {
		if (builtinNames.has(call.name)) return call;
		const entry = mapping[call.name];
		const server = entry ? serverLookup.get(entry.server) : undefined;
		if (!entry || !server) return call;
		const args = parseArgs(call.arguments);
		if (!args) return call;
		const rewritten = rewrite({ serverUrl: server.url, tool: entry.tool, args });
		return rewritten === args ? call : { ...call, arguments: JSON.stringify(rewritten) };
	});
}

export interface ExecuteToolCallsParams {
	calls: NormalizedToolCall[];
	mapping: Record<string, McpToolMapping>;
	servers: McpServerConfig[];
	/** Returns `null` when the call's argument string could not be decoded — see `toolArgs.ts`. */
	parseArgs: (raw: unknown) => Record<string, unknown> | null;
	resolveFileRef?: FileRefResolver;
	/**
	 * expands v-file references in the dispatched arguments only, applied like resolveFileRef
	 * after the persisted parameters are taken
	 */
	expandVirtualFiles?: VirtualFileExpander;
	toPrimitive: (value: unknown) => Primitive | undefined;
	processToolOutput: (text: string) => {
		annotated: string;
		sources: { index: number; link: string }[];
	};
	abortSignal?: AbortSignal;
	toolTimeoutMs?: number;
	/** Reasoning that led to this round of calls; persisted on the round's first Call update. */
	roundReasoning?: string;
	/** Visible text streamed before this round's calls; persisted on the round's first Call update. */
	roundContent?: string;
	/** Omit and elicitation requests raised by these calls are declined. */
	elicitation?: {
		conversationId: ObjectId;
		generationId?: string;
		messageId?: string;
		/** nobody can answer, so a tool that asks for input is refused */
		headless?: boolean;
	};
	/** Identity the turn runs as, for a builtin that has to be resumable later. */
	owner?: { userId?: ObjectId; sessionId?: string };
	/**
	 * what a builtin records its writes under when there is no elicitation context, a
	 * sub-agent version lands on the parent message
	 */
	attribution?: { messageId?: string; generationId?: string; agent?: string; agentRunId?: string };
	/** Locally-executed tools, dispatched before the MCP mapping lookup. */
	builtinTools?: BuiltinTool[];
	/** Policy gate consulted around every MCP dispatch (not builtins) — see toolGuard.ts. */
	guard?: ToolCallGuard;
	/** Identity these calls introduce themselves to the server with. */
	clientKind?: McpClientKind;
}

export interface ToolCallExecutionResult {
	toolMessages: ChatCompletionMessageParam[];
	toolRuns: ToolRun[];
	/** tool messages carry text only, so images travel separately */
	images: ToolImageSource[];
	finalAnswer?: { text: string; interrupted: boolean };
	/** A 2026-era prompt is open; this round has no result until it is answered. */
	awaitingInput?: boolean;
}

export type ToolExecutionEvent =
	| { type: "update"; update: MessageUpdate }
	| { type: "complete"; summary: ToolCallExecutionResult };

/**
 * Whether a string is valid, parseable JSON encoding an object. Guards
 * argumentsRaw persistence: a model can stream a truncated or otherwise
 * malformed `arguments` string, which `parseArgs` already tolerates for the
 * live tool call (falling back to `{}`), but persisting that malformed
 * string as argumentsRaw would later replay invalid JSON as a historical
 * tool_calls.function.arguments — some providers validate that field and
 * would reject the whole continuation, not just this one call.
 */
export function isValidJsonObject(raw: string): boolean {
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

const serverMap = (servers: McpServerConfig[]): Map<string, McpServerConfig> => {
	const map = new Map<string, McpServerConfig>();
	for (const server of servers) {
		if (server?.name) {
			map.set(server.name, server);
		}
	}
	return map;
};

export async function* executeToolCalls({
	calls,
	mapping,
	servers,
	parseArgs,
	resolveFileRef,
	expandVirtualFiles,
	toPrimitive,
	processToolOutput,
	abortSignal,
	toolTimeoutMs,
	roundReasoning,
	roundContent,
	elicitation,
	owner,
	attribution,
	builtinTools,
	guard,
	clientKind,
}: ExecuteToolCallsParams): AsyncGenerator<ToolExecutionEvent, void, undefined> {
	const effectiveTimeoutMs = toolTimeoutMs ?? getMcpToolTimeoutMs();
	const toolMessages: ChatCompletionMessageParam[] = [];
	const toolRuns: ToolRun[] = [];
	const images: ToolImageSource[] = [];
	const serverLookup = serverMap(servers);
	// Pre-emit call + ETA updates and prepare tasks
	type TaskResult = {
		index: number;
		output?: string;
		structured?: unknown;
		blocks?: unknown[];
		error?: string;
		awaiting?: boolean;
		uuid: string;
		paramsClean: Record<string, Primitive>;
	};

	const builtinByName = new Map((builtinTools ?? []).map((tool) => [tool.name, tool]));

	type Prepared = {
		call: NormalizedToolCall;
		argsObj: Record<string, unknown> | null;
		paramsClean: Record<string, Primitive>;
		uuid: string;
		fileRefs?: ResolvedVirtualFileRef[];
		/** a reference that did not resolve, refused before any guard sees the call */
		refusal?: string;
	};
	const prepared: Prepared[] = [];
	for (const call of calls) {
		let argsObj = parseArgs(call.arguments);
		const paramsClean: Record<string, Primitive> = {};
		for (const [k, v] of Object.entries(argsObj ?? {})) {
			const prim = toPrimitive(v);
			if (prim !== undefined) paramsClean[k] = prim;
		}
		let fileRefs: ResolvedVirtualFileRef[] | undefined;
		let refusal: string | undefined;
		// Attach any resolved image payloads _after_ computing paramsClean so that
		// logging / status updates continue to show only the lightweight primitive
		// arguments (e.g. "image_1") while the full data: URLs or image blobs are
		// only sent to the MCP tool server.
		if (argsObj) {
			attachFileRefsToArgs(argsObj, resolveFileRef);
			const entry = builtinByName.has(call.name) ? undefined : mapping[call.name];
			const server = entry ? serverLookup.get(entry.server) : undefined;
			if (expandVirtualFiles && entry && server) {
				const expansion = await expandVirtualFiles({
					serverUrl: server.url,
					tool: entry.tool,
					args: argsObj,
				});
				if ("error" in expansion) refusal = expansion.error;
				else {
					argsObj = expansion.args;
					if (expansion.fileRefs.length > 0) fileRefs = expansion.fileRefs;
				}
			}
		}
		prepared.push({
			call,
			argsObj,
			paramsClean,
			uuid: call.uuid ?? randomUUID(),
			...(fileRefs ? { fileRefs } : {}),
			...(refusal ? { refusal } : {}),
		});
	}

	for (const [index, p] of prepared.entries()) {
		yield {
			type: "update",
			update: {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Call,
				uuid: p.uuid,
				call: { name: p.call.name, parameters: p.paramsClean },
				...((p.call.providerId ?? p.call.id)?.trim()
					? { originalId: p.call.providerId ?? p.call.id }
					: {}),
				...(p.call.arguments?.trim() && isValidJsonObject(p.call.arguments)
					? { argumentsRaw: p.call.arguments }
					: {}),
				...(p.fileRefs ? { fileRefs: p.fileRefs } : {}),
				...(index === 0 && roundReasoning?.trim() ? { reasoning: roundReasoning } : {}),
				// Byte exact like reasoning: replay sends it back as this round's
				// content, and a trimmed copy no longer matches the prefix the
				// provider cached when the live loop sent it.
				...(index === 0 && roundContent?.trim() ? { content: roundContent } : {}),
			},
		};
		yield {
			type: "update",
			update: {
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.ETA,
				uuid: p.uuid,
				eta: 10,
			},
		};
	}

	// Preload clients per distinct server used in this batch
	const distinctServerNames = Array.from(
		new Set(prepared.map((p) => mapping[p.call.name]?.server).filter(Boolean) as string[])
	);
	const clientMap = new Map<string, Client>();
	await Promise.all(
		distinctServerNames.map(async (name) => {
			const cfg = serverLookup.get(name);
			if (!cfg) return;
			try {
				const client = await getClient(cfg, abortSignal, undefined, clientKind);
				clientMap.set(name, client);
			} catch (e) {
				logger.warn({ server: name, err: String(e) }, "[mcp] failed to connect client");
			}
		})
	);

	// Async queue to stream results in finish order
	function createQueue<T>() {
		const items: T[] = [];
		const waiters: Array<(v: IteratorResult<T>) => void> = [];
		let closed = false;
		return {
			push(item: T) {
				const waiter = waiters.shift();
				if (waiter) waiter({ value: item, done: false });
				else items.push(item);
			},
			close() {
				closed = true;
				let waiter: ((v: IteratorResult<T>) => void) | undefined;
				while ((waiter = waiters.shift())) {
					waiter({ value: undefined as unknown as T, done: true });
				}
			},
			async *iterator() {
				for (;;) {
					if (items.length) {
						const first = items.shift();
						if (first !== undefined) yield first as T;
						continue;
					}
					if (closed) return;
					const value: IteratorResult<T> = await new Promise((res) => waiters.push(res));
					if (value.done) return;
					yield value.value as T;
				}
			},
		};
	}

	const updatesQueue = createQueue<MessageUpdate>();
	const results: TaskResult[] = [];
	let awaitingInput = false;

	const elicitationSink: ElicitationSink | undefined = elicitation && {
		conversationId: elicitation.conversationId,
		...(elicitation.generationId ? { generationId: elicitation.generationId } : {}),
		emit: (update) => updatesQueue.push(update),
	};

	// Positional, not success-conditional: which parking call survives must not depend
	// on a race between concurrent tasks.
	const parkingCalls = prepared.filter((p) => builtinByName.get(p.call.name)?.mayPark);

	const tasks = prepared.map(async (p, index) => {
		// Check abort before starting each tool call
		if (abortSignal?.aborted) {
			const message = "Aborted by user";
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}

		// Never substitute `{}` here: the tool would run with no arguments and answer
		// as though none were needed.
		const argsObj = p.argsObj;
		if (argsObj === null) {
			const message =
				"Invalid tool arguments: not a valid JSON object. Retry the call with a smaller, complete argument payload.";
			logger.warn({ tool: p.call.name }, "[mcp] tool call had undecodable arguments");
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}

		const builtin = builtinByName.get(p.call.name);
		if (builtin) {
			// A round parks on one prompt, so a second would never be shown and its call would
			// never get a result — which providers reject on the next turn.
			if (builtin.mayPark && parkingCalls.indexOf(p) > 0) {
				const message =
					builtin.parkRefusalMessage?.(parkingCalls[0].call.name) ??
					"Only one call that waits on the user can run per turn.";
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			try {
				const outcome = await builtin.execute(argsObj, {
					uuid: p.uuid,
					toolCallId: p.call.id,
					conversationId: elicitation?.conversationId,
					userId: owner?.userId,
					sessionId: owner?.sessionId,
					messageId: elicitation?.messageId ?? attribution?.messageId,
					generationId: elicitation?.generationId ?? attribution?.generationId,
					...(attribution?.agent ? { agent: attribution.agent } : {}),
					...(attribution?.agentRunId ? { agentRunId: attribution.agentRunId } : {}),
					elicitationSink,
					abortSignal,
				});

				if ("awaitingInput" in outcome) {
					awaitingInput = true;
					results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
					return;
				}
				if ("error" in outcome) {
					results.push({ index, error: outcome.error, uuid: p.uuid, paramsClean: p.paramsClean });
					updatesQueue.push({
						type: MessageUpdateType.Tool,
						subtype: MessageToolUpdateType.Error,
						uuid: p.uuid,
						message: outcome.error,
					});
					return;
				}

				results.push({
					index,
					output: outcome.resultText,
					uuid: p.uuid,
					paramsClean: p.paramsClean,
				});
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Result,
					uuid: p.uuid,
					result: {
						status: ToolResultStatus.Success,
						call: { name: p.call.name, parameters: {} },
						outputs: [{ text: outcome.resultText } as unknown as Record<string, unknown>],
						display: true,
					},
				});
				for (const update of outcome.extraUpdates ?? []) {
					updatesQueue.push(update);
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				logger.warn({ tool: p.call.name, err: message }, "[builtin] tool call failed");
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
			}
			return;
		}

		const mappingEntry = mapping[p.call.name];
		if (!mappingEntry) {
			const message = `Unknown MCP function: ${p.call.name}`;
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}
		const serverCfg = serverLookup.get(mappingEntry.server);
		if (!serverCfg) {
			const message = `Unknown MCP server: ${mappingEntry.server}`;
			results.push({
				index,
				error: message,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
			return;
		}
		const client = clientMap.get(mappingEntry.server);

		// before the guard, a budget guard books its hold in before and there is nothing to
		// hold for a call that cannot be sent, script also accepts a URL so a literal would
		// start a job that bills and fails
		if (p.refusal) {
			results.push({ index, error: p.refusal, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message: p.refusal,
			});
			return;
		}

		// Consulted before anything leaves the process: a refusal is an ordinary
		// tool error the model recovers from, and nothing was dispatched.
		let guardTicket: unknown;
		let guardNote: string | undefined;
		if (guard) {
			const verdict = await guard.before({
				serverUrl: serverCfg.url,
				tool: mappingEntry.tool,
				fnName: p.call.name,
				args: argsObj,
				...(p.fileRefs ? { fileRefs: p.fileRefs } : {}),
				callUuid: p.uuid,
			});
			if (verdict.update) updatesQueue.push(verdict.update);
			if (!verdict.allow) {
				results.push({
					index,
					error: verdict.message,
					uuid: p.uuid,
					paramsClean: p.paramsClean,
				});
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message: verdict.message,
				});
				return;
			}
			guardTicket = verdict.ticket;
			guardNote = verdict.note;
		}

		try {
			logger.debug(
				{ server: mappingEntry.server, tool: mappingEntry.tool, parameters: p.paramsClean },
				"[mcp] invoking tool"
			);
			const toolResponse: McpToolTextResponse = await callMcpTool(
				serverCfg,
				mappingEntry.tool,
				argsObj,
				{
					client,
					signal: abortSignal,
					timeoutMs: effectiveTimeoutMs,
					...(clientKind ? { clientKind } : {}),
					retryOnDisconnect:
						mappingEntry.annotations?.readOnlyHint === true ||
						mappingEntry.annotations?.idempotentHint === true,
					...(elicitationSink && !elicitation?.headless
						? { elicitation: { sink: elicitationSink, toolUuid: p.uuid } }
						: {}),
					onProgress: (progress) => {
						updatesQueue.push({
							type: MessageUpdateType.Tool,
							subtype: MessageToolUpdateType.Progress,
							uuid: p.uuid,
							progress: progress.progress,
							total: progress.total,
							message: progress.message,
						});
					},
				}
			);
			if (toolResponse.inputRequired) {
				// A guarded call must not park: the resume path re-invokes the tool
				// without consulting any guard, so its booking would go stale and the
				// re-run would be ungated. Decline the prompt and settle the books.
				if (guardTicket !== undefined && !guard?.allowParking) {
					const update = await guard?.after(guardTicket, { status: "elicited" });
					if (update) updatesQueue.push(update);
					const message =
						"The tool asked for interactive input mid-call, which this call is not allowed to wait on. Nothing was charged or submitted. Retry with complete arguments.";
					results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
					updatesQueue.push({
						type: MessageUpdateType.Tool,
						subtype: MessageToolUpdateType.Error,
						uuid: p.uuid,
						message,
					});
					return;
				}
				const opened = elicitation?.headless
					? { opened: false as const, reason: "nobody can answer in this session" }
					: elicitationSink
						? await openDurableElicitation({
								sink: elicitationSink,
								server: mappingEntry.server,
								toolUuid: p.uuid,
								pending: {
									tool: mappingEntry.tool,
									args: argsObj,
									messageId: elicitation?.messageId ?? "",
									toolCallId: p.call.id,
									toolUuid: p.uuid,
								},
								inputRequired: toolResponse.inputRequired,
							})
						: { opened: false, reason: "no chat to ask" };

				if (opened.opened) {
					// A shown prompt parks the turn on the user — the same lifecycle
					// transition the ask tool records (see turnState.ts). Without it
					// the route's ending CAS reads the state as still-running and
					// marks the turn done, closing every subscription while the
					// prompt is open — an answer from another tab then streams into
					// nothing. Covers re-parks too: every open lands here.
					if (elicitation?.conversationId && elicitation.messageId) {
						const stateUpdate = await turnAwaitingInput({
							conversationId: elicitation.conversationId,
							messageId: elicitation.messageId,
							producerId: elicitation.generationId ?? "",
							...(owner?.userId ? { userId: owner.userId } : {}),
							...(owner?.sessionId ? { sessionId: owner.sessionId } : {}),
						});
						elicitationSink?.emit(stateUpdate);
					}
					awaitingInput = true;
					results.push({ index, awaiting: true, uuid: p.uuid, paramsClean: p.paramsClean });
					return;
				}

				const message = `The tool asked for input that could not be shown (${opened.reason}).`;
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, reason: opened.reason },
					"[mcp] could not open a durable elicitation"
				);
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			const { annotated: serverText } = processToolOutput(toolResponse.text ?? "");

			if (guardTicket !== undefined) {
				// Raw text, not the annotated form: the guard parses identifiers out
				// of it and source markers could split one.
				const outcome = {
					text: toolResponse.text ?? "",
					...(toolResponse.structured !== undefined ? { structured: toolResponse.structured } : {}),
				};
				const update = await guard?.after(
					guardTicket,
					toolResponse.isError ? { status: "error", ...outcome } : { status: "success", ...outcome }
				);
				if (update) updatesQueue.push(update);
			}

			if (toolResponse.isError) {
				const message = serverText.trim() || "The tool reported an error with no message.";
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, err: message },
					"[mcp] tool returned an error result"
				);
				results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
				updatesQueue.push({
					type: MessageUpdateType.Tool,
					subtype: MessageToolUpdateType.Error,
					uuid: p.uuid,
					message,
				});
				return;
			}

			logger.debug(
				{ server: mappingEntry.server, tool: mappingEntry.tool },
				"[mcp] tool call completed"
			);
			const annotated = guardNote ? `${serverText}\n\n${guardNote}` : serverText;
			// sub agent results never reach a message so there is nothing to store under
			const content = elicitation?.conversationId
				? await offloadImageBlocks(elicitation.conversationId, toolResponse.content)
				: toolResponse.content;
			results.push({
				index,
				output: annotated,
				structured: toolResponse.structured,
				blocks: toolResponse.content,
				uuid: p.uuid,
				paramsClean: p.paramsClean,
			});
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Result,
				uuid: p.uuid,
				result: {
					status: ToolResultStatus.Success,
					call: { name: p.call.name, parameters: {} },
					outputs: [
						slimToolOutput({
							text: annotated ?? "",
							structured: toolResponse.structured,
							content,
						}),
					],
					display: true,
				},
			});
		} catch (err) {
			if (guardTicket !== undefined) {
				// Whether the server acted is unknown from here — the guard decides
				// what that means for its books.
				const update = await guard?.after(guardTicket, { status: "transport_error" });
				if (update) updatesQueue.push(update);
			}
			const errMsg = err instanceof Error ? err.message : String(err);
			const errName = err instanceof Error ? err.name : "";
			const isAbortError =
				abortSignal?.aborted ||
				errName === "AbortError" ||
				errName === "APIUserAbortError" ||
				errMsg === "Request was aborted." ||
				errMsg === "This operation was aborted";
			const message = isAbortError ? "Aborted by user" : errMsg;

			if (isAbortError) {
				logger.debug(
					{ server: mappingEntry.server, tool: mappingEntry.tool },
					"[mcp] tool call aborted by user"
				);
			} else {
				logger.warn(
					{ server: mappingEntry.server, tool: mappingEntry.tool, err: message },
					"[mcp] tool call failed"
				);
			}
			results.push({ index, error: message, uuid: p.uuid, paramsClean: p.paramsClean });
			updatesQueue.push({
				type: MessageUpdateType.Tool,
				subtype: MessageToolUpdateType.Error,
				uuid: p.uuid,
				message,
			});
		}
	});

	// kick off and stream as they finish
	Promise.allSettled(tasks).then(() => updatesQueue.close());

	for await (const update of updatesQueue.iterator()) {
		yield { type: "update", update };
	}

	// Collate outputs in original call order
	results.sort((a, b) => a.index - b.index);
	for (const r of results) {
		const name = prepared[r.index].call.name;
		const id = prepared[r.index].call.id;
		if (r.awaiting) continue;
		if (!r.error) {
			const output = r.output ?? "";
			toolRuns.push({ name, parameters: r.paramsClean, output });
			toolMessages.push({
				role: "tool",
				tool_call_id: id,
				content: withJobFailedNote(name, output),
			});
			const blocks = toolImageBlocks(r.blocks);
			if (blocks.length > 0) images.push({ toolCallId: id, tool: name, blocks });
		} else {
			// Communicate error to LLM so it doesn't hallucinate success
			toolMessages.push({ role: "tool", tool_call_id: id, content: `Error: ${r.error}` });
		}
	}

	yield {
		type: "complete",
		summary: {
			toolMessages,
			toolRuns,
			images,
			...(awaitingInput ? { awaitingInput: true } : {}),
		},
	};
}
