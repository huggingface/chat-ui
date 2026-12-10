import type { ObjectId } from "mongodb";

export interface SlackConnection {
	/** Home workspace of the authenticated user; teamId remains the installation. */
	userTeamId?: string;
	/** Only set after verified Slack OIDC identity matches the connection ticket. */
	verifiedSlackIdentity?: boolean;
	_id: string;
	teamId: string;
	slackUserId: string;
	userId: ObjectId;
	sessionId: string;
	updatedAt: Date;
}
export interface SlackLink {
	userTeamId?: string;
	channel?: string;
	_id: string;
	teamId: string;
	slackUserId: string;
	expiresAt: Date;
}
export interface SlackThread {
	deletedAt?: Date;
	_id: string;
	teamId: string;
	channel: string;
	threadTs: string;
	owner: string;
	/** Home workspace of the owner; absent legacy values mean the installation workspace. */
	ownerTeamId?: string;
	/** Absent on legacy shared-token threads. Never changed after creation. */
	hfUserId?: ObjectId;
	watching: boolean;
	pollAt?: Date;
	contextThroughTs?: string;
	/** btw questions answered in the thread, left out of the next turn's context */
	sideQuestionTs?: string[];
	renderFailures?: number;
	nextRenderAt?: Date;
	/** picked from the status card, applied when the owner's next request starts */
	pendingModel?: string;
	conversationId: ObjectId;
	createdAt: Date;
	updatedAt: Date;
}

export interface SlackInput {
	_id: string;
	threadId: string;
	user: string;
	text: string;
	resumeElicitationId?: string;
	retry?: boolean;
	expectedMessageId?: string;
	expectedGenerationId?: string;
	ts: string;
	status: "queued" | "running" | "done" | "failed";
	createdAt: Date;
	updatedAt: Date;
	/** An interrupted dispatch is never automatically submitted a second time. */
	error?: string;
	failureNotified?: boolean;
	/** the 👀 on the request was swapped for ✅ once its turn finished */
	finishedReaction?: boolean;
}

export interface SlackDelivery {
	/** Public progress retained independently of the changing status card. */
	publicText?: string;
	publicSnapshot?: string;
	questionId?: string;
	questionSnapshot?: string;
	statusClosed?: boolean;
	questionFinalized?: boolean;
	_id: string;
	threadId: string;
	messageId: string;
	parts: string[];
	digest?: string;
	updatedAt: Date;
}

export interface SlackLease {
	_id: string;
	owner: string;
	until: Date;
}

/** Another workspace's install of the app; the home workspace comes from SLACK_ML_BOT_TOKEN. */
export interface SlackInstallation {
	/** Slack workspace (team) ID */
	_id: string;
	teamName: string;
	appId: string;
	/** encrypted with MCP_OAUTH_ENCRYPTION_KEY; empty once a disabled workspace uninstalls */
	botToken: string;
	botUserId: string;
	scopes: string[];
	installedBy: string;
	/** set by an operator to stop serving the workspace; uninstalling or reinstalling does not clear it */
	disabled?: boolean;
	installedAt: Date;
	updatedAt: Date;
}
