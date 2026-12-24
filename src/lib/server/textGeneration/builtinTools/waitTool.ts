import { randomUUID } from "crypto";
import { ObjectId } from "mongodb";
import { collections } from "$lib/server/database";
import { turnParkWithdrawn, turnWaiting } from "$lib/server/generation/turnState";
import { logger } from "$lib/server/logger";
import { claimServiceEvents } from "$lib/server/mlRegistry/events";
import { hasQueuedInputs } from "$lib/server/queuedInputs/store";
import { wakeParkForQueuedInput } from "$lib/server/queuedInputs/deliver";
import type { ServiceEvent, ServicePush } from "$lib/types/MlService";
import { waitParkRefusal } from "./parkRefusal";
import type { BuiltinTool } from "./types";

export const WAIT_TOOL_NAME = "wait";

/**
 * Below this a wait is not worth a turn — the model should just call the tool
 * again. Above it, the sweep interval stops being the dominant error.
 */
const MIN_WAIT_SECONDS = 15;
/**
 * A single wait is capped well under the parked-row TTL. Longer waits are
 * expressed as several hops, which also gives the model a chance to notice the
 * thing it is waiting for has failed.
 */
const MAX_WAIT_SECONDS = 30 * 60;

/**
 * Parking is cheap per hop and unbounded in aggregate: park, resume, park again
 * is a loop that costs a turn each time and never returns to the user. This is
 * the ceiling on hops in one conversation — the same role the repetition guard
 * plays for tool calls. Sized for the check-early-then-stretch cadence the
 * tool description asks for: frequent short checks are the intended shape, so
 * the cap exists to stop a runaway loop, not to ration checks.
 */
const MAX_WAITS_PER_CONVERSATION = 100;

const WAITING_PREPROMPT =
	`WAITING: When work you started needs time — a training job, a long evaluation — call ${WAIT_TOOL_NAME} ` +
	`rather than calling its status tool again straight away. Polling in a tight loop does not make the work ` +
	`finish sooner, and it spends the turn you will need to act on the result.`;

/** pass serviceEvents only where an ending job wakes the wait, the guidance promises that wake */
export function createWaitTool({ serviceEvents }: { serviceEvents: boolean }): BuiltinTool {
	return {
		name: WAIT_TOOL_NAME,
		definition: {
			type: "function" as const,
			function: {
				name: WAIT_TOOL_NAME,
				description:
					"Stop and come back later. Use this while waiting on something that takes real " +
					"time — a training job, a long evaluation — instead of calling its status tool " +
					"again immediately. Your turn ends here and resumes automatically after the delay, " +
					"with everything you have done so far intact. Calling a status tool in a tight " +
					"loop does not make the work finish sooner; it burns the turn.",
				parameters: {
					type: "object",
					properties: {
						seconds: {
							type: "integer",
							minimum: MIN_WAIT_SECONDS,
							maximum: MAX_WAIT_SECONDS,
							description: serviceEvents
								? "How long to wait before being woken. The harness watches every job and " +
									"sandbox you launched and wakes you the moment one ends or fails, so size the " +
									"wait for when you next need to act — the time the work is expected to take " +
									"from here — not to catch a crash. You do not need short first waits for that."
								: "How long to wait before being woken. Check early, then stretch: failures " +
									"cluster in a run's first minutes (image pull, dependency install, the " +
									"first training step), so keep the first wait after a submit short — a " +
									"minute or two — and lengthen later waits as the run proves itself. A " +
									"short check on a healthy run costs almost nothing; a long wait over a " +
									"job that died at step one loses the whole gap.",
						},
						reason: {
							type: "string",
							description:
								"What you are waiting for, in a few words. Shown to the user while you wait.",
						},
					},
					required: ["seconds", "reason"],
				},
			},
		},
		mayPark: true,
		parkRefusalMessage: waitParkRefusal,
		preprompt: serviceEvents
			? `${WAITING_PREPROMPT} The harness watches every job and sandbox you launched and wakes you the ` +
				`moment one ends or fails, so ask for a delay that matches the time the work has left rather ` +
				`than a short one to catch a crash, and check the status once when you wake.`
			: `${WAITING_PREPROMPT} Ask for a delay that matches the work, and check the status once when you wake.`,

		async execute(args, ctx) {
			const seconds = Math.round(Number(args.seconds));
			const reason = typeof args.reason === "string" ? args.reason.trim() : "";

			if (!Number.isFinite(seconds)) {
				return {
					error: `'seconds' must be a number between ${MIN_WAIT_SECONDS} and ${MAX_WAIT_SECONDS}.`,
				};
			}
			if (!reason) {
				return { error: "'reason' must say what you are waiting for." };
			}
			if (!ctx.conversationId || !ctx.messageId) {
				// Nothing to resume into; better to say so than to park a turn nothing can wake.
				return { error: "Waiting is not available in this context. Continue without it." };
			}
			if (ctx.abortSignal?.aborted) {
				// The user already stopped this turn; parking now would resurrect
				// it at `resumeAt` with nobody left to stop it again.
				return { error: "The user stopped this turn, so the wait was not started." };
			}

			// delivery only reaches a parked turn, an end before this call would sit out the whole wait
			if (serviceEvents) {
				const ended = await claimServiceEvents(ctx.conversationId);
				if (ended.length > 0) return { resultText: waitSkippedResultText(ended) };
			}

			// the round boundary right after this call reads it
			if (await hasQueuedInputs(ctx.conversationId)) {
				return {
					resultText:
						"Did not wait: the user sent you a message. If it follows this result, read it " +
						"first; wait again if nothing changes what you are waiting for.",
				};
			}

			const clamped = Math.min(Math.max(seconds, MIN_WAIT_SECONDS), MAX_WAIT_SECONDS);

			const hops = await collections.parkedCalls.countDocuments({
				conversationId: ctx.conversationId,
			});
			if (hops >= MAX_WAITS_PER_CONVERSATION) {
				return {
					error:
						`This conversation has already waited ${hops} times, which is the limit. ` +
						"Stop waiting: report what you know and what is still unfinished, and let the user decide.",
				};
			}

			const parkedCallId = randomUUID();
			const parkedRowId = new ObjectId();
			const now = new Date();
			await collections.parkedCalls.insertOne({
				_id: parkedRowId,
				parkedCallId,
				conversationId: ctx.conversationId,
				...(ctx.generationId ? { generationId: ctx.generationId } : {}),
				messageId: ctx.messageId,
				toolCallId: ctx.toolCallId,
				toolUuid: ctx.uuid,
				kind: "timer",
				status: "waiting",
				resumeAt: new Date(now.getTime() + clamped * 1000),
				reason,
				...(ctx.userId ? { userId: ctx.userId } : {}),
				...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
				attempts: 0,
				createdAt: now,
				updatedAt: now,
			});

			const abandonRow = () =>
				collections.parkedCalls.updateOne(
					{ _id: parkedRowId, status: "waiting" },
					{
						$set: {
							status: "abandoned",
							abandonedReason: "Stopped by the user",
							updatedAt: new Date(),
						},
					}
				);

			// A stop that landed between the check above and the insert missed
			// the abandon pass in the stop path; close this row ourselves
			// instead of leaving a live park behind a stopped turn.
			if (ctx.abortSignal?.aborted) {
				await abandonRow();
				return { error: "The user stopped this turn, so the wait was not started." };
			}

			// The park is a lifecycle transition: record it on the turn state and
			// send it in-band, so every subscriber learns the absolute deadline from
			// the same channel that carries the rest of the turn.
			const turnKey = {
				conversationId: ctx.conversationId,
				messageId: ctx.messageId,
				producerId: ctx.generationId ?? "",
				...(ctx.userId ? { userId: ctx.userId } : {}),
				...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
			};
			const stateUpdate = await turnWaiting(turnKey, {
				until: new Date(now.getTime() + clamped * 1000),
				reason,
			});

			// A stop during the write above can see the old `running` state and
			// skip it, then this write lands `waiting` with no park left to wake
			// it. This producer is still live, so take the turn back and let its
			// own end close it.
			if (ctx.abortSignal?.aborted) {
				await abandonRow();
				await turnParkWithdrawn(turnKey);
				return { error: "The user stopped this turn, so the wait was not started." };
			}

			logger.info(
				{ parkedCallId, conversationId: ctx.conversationId.toString(), seconds: clamped, reason },
				"[wait] turn parked"
			);
			ctx.elicitationSink?.emit(stateUpdate);

			// a message queued between the check above and the insert found no wait to wake
			if (await hasQueuedInputs(ctx.conversationId)) {
				await wakeParkForQueuedInput(ctx.conversationId);
			}

			return { awaitingInput: true };
		},
	};
}

function formatDuration(totalSeconds: number): string {
	if (totalSeconds < 60) return `${totalSeconds}s`;
	const minutes = Math.floor(totalSeconds / 60);
	if (minutes < 60) {
		const seconds = totalSeconds % 60;
		return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
	}
	const hours = Math.floor(minutes / 60);
	return minutes % 60 > 0 ? `${hours}h${minutes % 60}m` : `${hours}h`;
}

const listed = (items: string[]): string =>
	items.length > 1
		? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
		: items.join("");

const atCommit = (push: ServicePush): string =>
	push.commit ? `${push.uri} at commit ${push.commit.slice(0, 7)}` : push.uri;

/** what the harness saw land on the hub during the run, empty when nothing did */
function pushedText(pushes: ServicePush[]): string {
	const landed = pushes.filter((push) => push.status === "pushed");
	const named = landed.filter((push) => !push.discovered);
	const discovered = landed.filter((push) => push.discovered);
	return [
		named.length > 0 ? `Pushed ${listed(named.map(atCommit))}.` : "",
		discovered.length > 0
			? `Also changed during the run, not named in the script: ${listed(discovered.map(atCommit))}.`
			: "",
	]
		.filter(Boolean)
		.join(" ");
}

const withPushed = (text: string, pushed: string) => (pushed ? `${text} ${pushed}` : text);

/** status and the next step only, never log lines, reading those is left to the model */
export function serviceEventText(event: ServiceEvent): string {
	const after = event.ranSeconds !== undefined ? ` after ${formatDuration(event.ranSeconds)}` : "";
	if (event.kind === "sandbox") {
		const flavor = event.flavor ? ` (${event.flavor})` : "";
		return (
			`Sandbox ${event.name ?? event.handle ?? event.jobId}${flavor} stopped: ${event.to}${after}. ` +
			"Create a new one if you still need it."
		);
	}
	const details = [event.flavor, event.name ? `id ${event.jobId}` : undefined].filter(Boolean);
	const job = `Job ${event.name ?? event.jobId}${details.length > 0 ? ` (${details.join(", ")})` : ""}`;
	const pushes = event.pushes ?? [];
	const pushed = pushedText(pushes);
	switch (event.to) {
		case "ERROR":
			return withPushed(
				`${job} failed: ERROR${after}. Read its logs with check_job before changing anything.`,
				pushed
			);
		case "COMPLETED": {
			// missing is news only when the run finished, a failed one already says why nothing landed
			const missing = pushes.filter((push) => push.status === "missing").map((push) => push.uri);
			if (missing.length > 0) {
				return withPushed(
					`${job} completed${after}, but ${listed(missing)} received no new commit during the ` +
						"run. Read the end of its logs with check_job: the push most likely failed.",
					pushed
				);
			}
			if (pushed) {
				return `${job} completed${after}. ${pushed} Confirm the result with check_job before reporting it.`;
			}
			return (
				`${job} completed${after}. Confirm the result and that its outputs were pushed with ` +
				"check_job before reporting it."
			);
		}
		case "CANCELED":
			return withPushed(
				`${job} was cancelled${after}. If you did not cancel it, read its logs with check_job ` +
					"to find out why.",
				pushed
			);
		case "DELETED":
			return withPushed(
				`${job} is gone${after}: the Hub no longer has it. Check that its outputs were pushed ` +
					"before relying on them.",
				pushed
			);
		default:
			return withPushed(
				`${job} ended: ${event.to}${after}. Read its logs with check_job before acting on it.`,
				pushed
			);
	}
}

const whatChanged = (events: ServiceEvent[]): string =>
	events.length === 1 ? `a ${events[0].kind} you started` : "jobs you started";

export function waitSkippedResultText(events: ServiceEvent[]): string {
	return [
		`Did not wait: ${whatChanged(events)} already changed state.`,
		...events.map(serviceEventText),
		"Act on this first, then call wait again if something else still needs time.",
	].join("\n");
}

/** The tool result the model reads on the round it wakes into. */
export function waitResumeResultText(park: {
	reason: string;
	resumeAt: Date;
	createdAt: Date;
	wokeEarlyAt?: Date;
	plannedResumeAt?: Date;
	serviceEvents?: ServiceEvent[];
	wokeByHarnessAt?: Date;
	wokeByUserMessageAt?: Date;
}): string {
	const waited = Math.round((park.resumeAt.getTime() - park.createdAt.getTime()) / 1000);
	const planned = park.plannedResumeAt
		? Math.round((park.plannedResumeAt.getTime() - park.createdAt.getTime()) / 1000)
		: undefined;
	const events = park.serviceEvents ?? [];
	// Naming the skipped wait is the load-bearing part: told only that it is
	// resumed, the model reads the short gap as "not ready after the wait I
	// asked for" and stretches the NEXT wait — the opposite of what a user
	// asking to check early wants.
	const early = park.wokeEarlyAt
		? `The user asked you to check early, cutting short ${planned ? `a ${planned}s wait` : "the wait"}. ` +
			"The short gap is their doing, not a signal about the work — size any further wait as you " +
			"would have without this check. "
		: park.wokeByHarnessAt && events.length > 0
			? `You were woken early${planned ? `, cutting short a ${planned}s wait,` : ""} because ` +
				`${whatChanged(events)} changed state; the short gap says nothing else about the work. `
			: park.wokeByUserMessageAt
				? `You were woken early${planned ? `, cutting short a ${planned}s wait,` : ""} because ` +
					"the user sent a message; the short gap says nothing about the work. "
				: "";
	if (events.length === 0) {
		return (
			`Waited ${waited}s for: ${park.reason}. ${early}You are now resumed. ` +
			"Check the status of what you were waiting for once, then act on what you find — " +
			"if it is still not ready, wait again rather than polling."
		);
	}
	return [
		`Waited ${waited}s for: ${park.reason}. ${early}`.trimEnd(),
		...events.map(serviceEventText),
		"You are now resumed. Act on these first; check anything else you were waiting for once, " +
			"and if it is still not ready, wait again rather than polling.",
	].join("\n");
}
