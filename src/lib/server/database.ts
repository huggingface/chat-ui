import { GridFSBucket, MongoClient, ReadPreference } from "mongodb";
// The mongodb driver require()s these lazily at runtime when the connection
// string uses authMechanism=MONGODB-AWS (IRSA / web identity in prod). Import
// them statically so dependency-cleanup passes don't strip them from
// package.json again — that already happened twice (97bf7184, 6d842efc) and
// the second time crash-looped prod with MongoMissingDependencyError.
import "aws4";
import "@aws-sdk/credential-providers";
import type { Conversation } from "$lib/types/Conversation";
import type { SharedConversation } from "$lib/types/SharedConversation";
import type { AbortedGeneration } from "$lib/types/AbortedGeneration";
import type { Generation, GenerationEvent } from "$lib/types/Generation";
import type { TurnState } from "$lib/types/TurnState";
import type { McpElicitation } from "$lib/types/McpElicitation";
import type { ParkedCall } from "$lib/types/ParkedCall";
import type { QueuedInput } from "$lib/types/QueuedInput";
import type { NestedAgentCall } from "$lib/types/NestedAgentCall";
import type { MlFile } from "$lib/types/MlFile";
import type { MlReview } from "$lib/types/MlReview";
import { ML_FILE_VERSION_INDEX } from "$lib/server/mlFiles/indexes";
import { ASK_ELICITATION_INDEXES } from "$lib/server/mcp/elicitationIndexes";
import { ML_REVIEW_ELICITATION_INDEXES } from "$lib/server/mlReviews/indexes";
import type { MlService } from "$lib/types/MlService";
import type { MlArtefact } from "$lib/types/MlArtefact";
import type { MlAgentRun } from "$lib/types/MlAgentRun";
import type { MlSource } from "$lib/types/MlSource";
import type { MlSessionLabel } from "$lib/types/MlSessionLabel";
import type { SpaceConsoleEntry, SpaceConsoleFrame } from "$lib/types/SpaceConsole";
import { SPACE_CONSOLE_INDEXES } from "$lib/server/spaceConsole/indexes";
import type { Settings } from "$lib/types/Settings";
import type { SavedMcpSelection } from "$lib/server/mcp/savedSelection";
import type { User } from "$lib/types/User";
import type { MessageEvent } from "$lib/types/MessageEvent";
import type { Session } from "$lib/types/Session";
import type { Assistant } from "$lib/types/Assistant";
import type { Report } from "$lib/types/Report";
import type { ConversationStats } from "$lib/types/ConversationStats";
import type { MigrationResult } from "$lib/types/MigrationResult";
import type { Semaphore } from "$lib/types/Semaphore";
import { MongoMemoryServer } from "mongodb-memory-server";
import { logger } from "$lib/server/logger";
import { building } from "$app/environment";
import type { TokenCache } from "$lib/types/TokenCache";
import { onExit } from "./exitHandler";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { existsSync, mkdirSync } from "fs";
import { findRepoRoot } from "./findRepoRoot";
import type { ConfigKey } from "$lib/types/ConfigKey";
import { config } from "$lib/server/config";
import type { MCPOAuthConnection } from "$lib/types/MCPOAuthConnection";
import type { MlAutomation, MlAutomationDelivery } from "$lib/types/MlAutomation";

import type {
	SlackThread,
	SlackInput,
	SlackDelivery,
	SlackLease,
	SlackConnection,
	SlackLink,
	SlackInstallation,
} from "./slack/types";

export const CONVERSATION_STATS_COLLECTION = "conversations.stats";
let mlSourcesIndexReady: Promise<string>;

export class Database {
	private client?: MongoClient;
	private mongoServer?: MongoMemoryServer;

	private static instance: Database;

	private async init() {
		const DB_FOLDER =
			config.MONGO_STORAGE_PATH ||
			join(findRepoRoot(dirname(fileURLToPath(import.meta.url))), "db");

		if (!config.MONGODB_URL) {
			logger.warn("No MongoDB URL found, using in-memory server");

			logger.info(`Using database path: ${DB_FOLDER}`);
			// Create db directory if it doesn't exist
			if (!existsSync(DB_FOLDER)) {
				logger.info(`Creating database directory at ${DB_FOLDER}`);
				mkdirSync(DB_FOLDER, { recursive: true });
			}

			this.mongoServer = await MongoMemoryServer.create({
				instance: {
					dbName: config.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : ""),
					dbPath: DB_FOLDER,
				},
				binary: {
					version: "7.0.18",
				},
			});
			this.client = new MongoClient(this.mongoServer.getUri(), {
				directConnection: config.MONGODB_DIRECT_CONNECTION === "true",
			});
		} else {
			this.client = new MongoClient(config.MONGODB_URL, {
				directConnection: config.MONGODB_DIRECT_CONNECTION === "true",
			});
		}

		try {
			logger.info("Connecting to database");
			await this.client.connect();
			logger.info("Connected to database");
			this.client.db(config.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : ""));
			await this.initDatabase();
		} catch (err) {
			logger.error(err, "Error connecting to database");
			process.exit(1);
		}

		// Disconnect DB on exit. Registered `last` so other exit handlers (e.g. the
		// reaper finalizing in-flight generations) finish their writes before the
		// client is force-closed.
		onExit(
			async () => {
				logger.info("Closing database connection");
				await this.client?.close(true);
				await this.mongoServer?.stop();
			},
			{ last: true }
		);
	}

	public static async getInstance(): Promise<Database> {
		if (!Database.instance) {
			Database.instance = new Database();
			await Database.instance.init();
		}

		return Database.instance;
	}

	/**
	 * Return mongoClient
	 */
	public getClient(): MongoClient {
		if (!this.client) {
			throw new Error("Database not initialized");
		}

		return this.client;
	}

	/**
	 * Return map of database's collections
	 */
	public getCollections() {
		if (!this.client) {
			throw new Error("Database not initialized");
		}

		const db = this.client.db(
			config.MONGODB_DB_NAME + (import.meta.env.MODE === "test" ? "-test" : "")
		);

		// Collections with default readPreference (primary) - critical for read-after-write consistency
		const mcpSelections = db.collection<SavedMcpSelection>("mcp.selections");
		const slackConnections = db.collection<SlackConnection>("slack.connections");
		const slackLinks = db.collection<SlackLink>("slack.links");
		const slackThreads = db.collection<SlackThread>("slack.threads");
		const slackInputs = db.collection<SlackInput>("slack.inputs");
		const slackDeliveries = db.collection<SlackDelivery>("slack.deliveries");
		const slackLeases = db.collection<SlackLease>("slack.leases");
		const slackInstallations = db.collection<SlackInstallation>("slack.installations");
		const conversations = db.collection<Conversation>("conversations");
		const settings = db.collection<Settings>("settings");
		const users = db.collection<User>("users");
		const sessions = db.collection<Session>("sessions");
		const messageEvents = db.collection<MessageEvent>("messageEvents");
		const abortedGenerations = db.collection<AbortedGeneration>("abortedGenerations");
		const generations = db.collection<Generation>("generations");
		const generationEvents = db.collection<GenerationEvent>("generationEvents");
		const turnStates = db.collection<TurnState>("turnStates");
		const mcpElicitations = db.collection<McpElicitation>("mcpElicitations");
		const parkedCalls = db.collection<ParkedCall>("parkedCalls");
		const queuedInputs = db.collection<QueuedInput>("queuedInputs");
		const nestedAgentCalls = db.collection<NestedAgentCall>("nestedAgentCalls");
		const mlFiles = db.collection<MlFile>("mlFiles");
		const mlReviews = db.collection<MlReview>("mlReviews");
		const mlServices = db.collection<MlService>("mlServices");
		const mlArtefacts = db.collection<MlArtefact>("mlArtefacts");
		const mlAgentRuns = db.collection<MlAgentRun>("mlAgentRuns");
		const mlSources = db.collection<MlSource>("mlSources");
		const mlSessionLabels = db.collection<MlSessionLabel>("mlSessionLabels");
		const spaceConsoleEntries = db.collection<SpaceConsoleEntry>("spaceConsoleEntries");
		const spaceConsoleFrames = db.collection<SpaceConsoleFrame>("spaceConsoleFrames");
		const mlAutomations = db.collection<MlAutomation>("mlAutomations");
		const mlAutomationDeliveries = db.collection<MlAutomationDelivery>("mlAutomationDeliveries");
		const semaphores = db.collection<Semaphore>("semaphores");
		const tokenCaches = db.collection<TokenCache>("tokens");
		const configCollection = db.collection<ConfigKey>("config");
		const migrationResults = db.collection<MigrationResult>("migrationResults");
		const mcpOAuthConnections = db.collection<MCPOAuthConnection>("mcpOAuthConnections");
		const sharedConversations = db.collection<SharedConversation>("sharedConversations");
		const bucket = new GridFSBucket(db, { bucketName: "files" });

		// Collections with secondaryPreferred - heavy reads, can tolerate slight replication lag
		const secondaryPreferred = ReadPreference.SECONDARY_PREFERRED;
		const assistants = db.collection<Assistant>("assistants", {
			readPreference: secondaryPreferred,
		});
		const conversationStats = db.collection<ConversationStats>(CONVERSATION_STATS_COLLECTION, {
			readPreference: secondaryPreferred,
		});
		const reports = db.collection<Report>("reports", {
			readPreference: secondaryPreferred,
		});
		const tools = db.collection("tools", {
			readPreference: secondaryPreferred,
		});
		return {
			slackConnections,
			slackLinks,
			slackThreads,
			slackInputs,
			slackDeliveries,
			slackLeases,
			slackInstallations,
			conversations,
			conversationStats,
			assistants,
			reports,
			sharedConversations,
			abortedGenerations,
			generations,
			generationEvents,
			turnStates,
			mcpElicitations,
			parkedCalls,
			queuedInputs,
			nestedAgentCalls,
			mlFiles,
			mlReviews,
			mlServices,
			mlArtefacts,
			mlAgentRuns,
			mlSources,
			mlSessionLabels,
			spaceConsoleEntries,
			spaceConsoleFrames,
			mlAutomations,
			mlAutomationDeliveries,
			settings,
			users,
			sessions,
			messageEvents,
			bucket,
			migrationResults,
			semaphores,
			tokenCaches,
			tools,
			config: configCollection,
			mcpSelections,
			mcpOAuthConnections,
		};
	}

	/**
	 * Init database once connected: Index creation
	 * @private
	 */
	private initDatabase() {
		const {
			slackThreads,
			slackLinks,
			conversations,
			conversationStats,
			assistants,
			reports,
			sharedConversations,
			abortedGenerations,
			generations,
			generationEvents,
			turnStates,
			mcpElicitations,
			parkedCalls,
			queuedInputs,
			nestedAgentCalls,
			mlFiles,
			mlReviews,
			mlServices,
			mlArtefacts,
			mlAgentRuns,
			mlSources,
			mlSessionLabels,
			spaceConsoleEntries,
			spaceConsoleFrames,
			mlAutomations,
			mlAutomationDeliveries,
			settings,
			users,
			sessions,
			messageEvents,
			semaphores,
			tokenCaches,
			config,
			mcpOAuthConnections,
		} = this.getCollections();

		conversations
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by sessionId and updatedAt")
			);
		conversations
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by userId and updatedAt")
			);
		conversations
			.createIndex(
				{ "message.id": 1, "message.ancestors": 1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messageId and ancestors")
			);
		// Not strictly necessary, could use _id, but more convenient. Also for stats
		// To do stats on conversation messages
		conversations
			.createIndex({ "messages.createdAt": 1 }, { sparse: true })
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messages createdAt")
			);
		// Unique index for stats
		conversationStats
			.createIndex(
				{
					type: 1,
					"date.field": 1,
					"date.span": 1,
					"date.at": 1,
					distinct: 1,
				},
				{ unique: true }
			)
			.catch((e) =>
				logger.error(
					e,
					"Error creating index for conversationStats by type, date.field and date.span"
				)
			);
		// Allow easy check of last computed stat for given type/dateField
		conversationStats
			.createIndex({
				type: 1,
				"date.field": 1,
				"date.at": 1,
			})
			.catch((e) => logger.error(e, "Error creating index for abortedGenerations by updatedAt"));
		abortedGenerations
			.createIndex({ updatedAt: 1 }, { expireAfterSeconds: 30 })
			.catch((e) =>
				logger.error(
					e,
					"Error creating index for abortedGenerations by updatedAt and expireAfterSeconds"
				)
			);
		abortedGenerations
			.createIndex({ conversationId: 1 }, { unique: true })
			.catch((e) =>
				logger.error(e, "Error creating index for abortedGenerations by conversationId")
			);
		generations
			.createIndex({ generationId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for generations by generationId"));
		generations
			.createIndex({ conversationId: 1, startedAt: -1 })
			.catch((e) =>
				logger.error(e, "Error creating index for generations by conversationId and startedAt")
			);
		generations
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for generations by userId"));
		generations
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for generations by sessionId"));
		// Serves the reaper's query: still-running runs ordered by heartbeat age.
		generations
			.createIndex({ status: 1, lastHeartbeatAt: 1 })
			.catch((e) =>
				logger.error(e, "Error creating index for generations by status and lastHeartbeatAt")
			);
		generations
			.createIndex(
				{ endedAt: 1 },
				{
					expireAfterSeconds: 7 * 24 * 60 * 60,
					partialFilterExpression: { endedAt: { $exists: true } },
				}
			)
			.catch((e) => logger.error(e, "Error creating TTL index for generations by endedAt"));

		// Unique so a retried insert is idempotent, and compound so it is also the
		// exact index the replay/tail range scan uses.
		generationEvents
			.createIndex({ generationId: 1, seq: 1 }, { unique: true })
			.catch((e) =>
				logger.error(e, "Error creating index for generationEvents by generationId and seq")
			);
		// The turn-scoped replay/tail scan, and the max-seq read a resumed producer
		// seeds its counter from. Not unique: legacy events lack the keys, and the
		// parked-call lease is what guarantees a single writer.
		generationEvents
			.createIndex({ conversationId: 1, messageId: 1, seq: 1 })
			.catch((e) => logger.error(e, "Error creating turn-scoped index for generationEvents"));
		generationEvents
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for generationEvents by createdAt"));

		// Expired on the same 24h clock as generationEvents.
		nestedAgentCalls
			.createIndex({ conversationId: 1, messageId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating turn-scoped index for nestedAgentCalls"));
		nestedAgentCalls
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for nestedAgentCalls by createdAt"));

		mlFiles
			.createIndex(ML_FILE_VERSION_INDEX.keys, ML_FILE_VERSION_INDEX.options)
			.catch((e) =>
				logger.error(e, "Error creating index for mlFiles by conversationId, name and version")
			);
		// no ttl, these rows are the durable record of what a session created
		mlServices
			.createIndex({ conversationId: 1, kind: 1, jobId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for mlServices by job"));
		mlServices
			.createIndex({ conversationId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlServices by conversationId"));
		// the poller claim, open rows that are due, oldest first
		mlServices
			.createIndex({ stage: 1, nextPollAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlServices by due time"));
		// read every tool round of a mode turn, partial because few rows ever carry the mark
		mlServices
			.createIndex(
				{ conversationId: 1, eventPendingSince: 1 },
				{ partialFilterExpression: { eventPendingSince: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for mlServices by pending event"));
		mlArtefacts
			.createIndex({ conversationId: 1, uri: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique index for mlArtefacts by uri"));
		mlArtefacts
			.createIndex({ conversationId: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlArtefacts by conversationId"));
		mlAgentRuns
			.createIndex({ conversationId: 1, startedAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlAgentRuns by conversationId"));
		mlSourcesIndexReady = mlSources.createIndex({ conversationId: 1, url: 1 }, { unique: true });
		void mlSourcesIndexReady.catch((e) =>
			logger.error(e, "Error creating unique index for mlSources by url")
		);
		// no ttl, a review is deleted with its conversation like the files it writes
		mlReviews
			.createIndex({ conversationId: 1, status: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlReviews by conversationId"));
		mlReviews
			.createIndex({ submittedAt: 1 }, { partialFilterExpression: { unresolved: true } })
			.catch((e) => logger.error(e, "Error creating index for mlReviews by unresolved submit"));
		mlReviews
			.createIndex(
				{ "delivery.status": 1, "delivery.takenAt": 1 },
				{ partialFilterExpression: { "delivery.status": { $in: ["pending", "sending"] } } }
			)
			.catch((e) => logger.error(e, "Error creating index for mlReviews by delivery"));
		mlSessionLabels
			.createIndex({ reconcileAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for mlSessionLabels by due time"));
		mlAutomations
			.createIndex({ userId: 1, createdAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for mlAutomations by user"));
		mlAutomationDeliveries
			.createIndex({ automationId: 1, status: 1, receivedAt: -1 })
			.catch((e) => logger.error(e, "Error creating index for mlAutomationDeliveries by run"));
		mlAutomationDeliveries
			.createIndex({ receivedAt: 1 }, { expireAfterSeconds: 30 * 86400 })
			.catch((e) => logger.error(e, "Error creating index for mlAutomationDeliveries expiry"));

		for (const index of SPACE_CONSOLE_INDEXES.entries) {
			spaceConsoleEntries
				.createIndex(index.keys, index.options)
				.catch((e) =>
					logger.error(e, `Error creating index for spaceConsoleEntries by ${index.label}`)
				);
		}
		for (const index of SPACE_CONSOLE_INDEXES.frames) {
			spaceConsoleFrames
				.createIndex(index.keys, index.options)
				.catch((e) =>
					logger.error(e, `Error creating index for spaceConsoleFrames by ${index.label}`)
				);
		}

		// One state document per turn; the unique key is what makes the upsert in
		// turnState.ts race-safe. Ended turns expire like ended generations do.
		turnStates
			.createIndex({ conversationId: 1, messageId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating unique turn index for turnStates"));
		turnStates
			.createIndex({ endedAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for turnStates by endedAt"));
		// Serve the live feed's per-tick owner scan, like the same pair on `generations`.
		turnStates
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for turnStates by userId"));
		turnStates
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for turnStates by sessionId"));

		parkedCalls
			.createIndex({ parkedCallId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by parkedCallId"));
		// The sweep itself: due rows, oldest first. Compound so a waiting row that is
		// not yet due costs nothing to skip.
		parkedCalls
			.createIndex({ status: 1, resumeAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by status and resumeAt"));
		parkedCalls
			.createIndex({ conversationId: 1 })
			.catch((e) => logger.error(e, "Error creating index for parkedCalls by conversationId"));
		// Rows outlive their usefulness once resumed; a week is long enough to debug a
		// run and short enough that the collection stays small.
		parkedCalls
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for parkedCalls by createdAt"));

		queuedInputs
			.createIndex({ conversationId: 1, status: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for queuedInputs by conversation"));
		queuedInputs
			.createIndex({ status: 1, checkedAt: 1, createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for queuedInputs by status"));
		queuedInputs
			.createIndex({ status: 1, takenAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for queuedInputs by claim"));
		queuedInputs
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for queuedInputs by createdAt"));

		mcpElicitations
			.createIndex({ elicitationId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for mcpElicitations by elicitationId"));
		// Keyed off expiry, not creation: MCP_ELICITATION_TIMEOUT_MS is unbounded, and a row
		// swept while its form is still on screen makes answering it 404.
		mcpElicitations
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 24 * 60 * 60 })
			.catch((e) => logger.error(e, "Error creating TTL index for mcpElicitations by expiresAt"));

		for (const index of ASK_ELICITATION_INDEXES) {
			mcpElicitations
				.createIndex(index.keys, index.options)
				.catch((e) =>
					logger.error(e, `Error creating index for mcpElicitations by ${index.label}`)
				);
		}
		// named, on the ask keys with another filter a generated name collides and only logs
		for (const index of ML_REVIEW_ELICITATION_INDEXES) {
			mcpElicitations
				.createIndex(index.keys, index.options)
				.catch((e) => logger.error(e, `Error creating index ${index.options.name}`));
		}

		sharedConversations.createIndex({ hash: 1 }, { unique: true }).catch((e) => logger.error(e));
		settings
			.createIndex({ sessionId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for settings by sessionId"));
		settings
			.createIndex({ userId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for settings by userId"));
		settings
			.createIndex({ assistants: 1 })
			.catch((e) => logger.error(e, "Error creating index for settings by assistants"));
		users
			.createIndex({ hfUserId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for users by hfUserId"));
		users
			.createIndex({ sessionId: 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating index for users by sessionId"));
		// No unicity because due to renames & outdated info from oauth provider, there may be the same username on different users
		users
			.createIndex({ username: 1 })
			.catch((e) => logger.error(e, "Error creating index for users by username"));
		// For stats queries filtering users by creation date
		users
			.createIndex({ createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for users by createdAt"));
		messageEvents
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 1 })
			.catch((e) => logger.error(e, "Error creating index for messageEvents by expiresAt"));
		slackThreads.createIndex({ conversationId: 1 }).catch((e) => logger.error(e));
		slackLinks
			.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e));
		slackLinks.createIndex({ teamId: 1, slackUserId: 1 }).catch((e) => logger.error(e));
		sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch((e) => logger.error(e));
		sessions
			.createIndex({ sessionId: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for sessions by sessionId"));
		assistants
			.createIndex({ createdById: 1, userCount: -1 })
			.catch((e) =>
				logger.error(e, "Error creating index for assistants by createdById and userCount")
			);
		assistants
			.createIndex({ userCount: 1 })
			.catch((e) => logger.error(e, "Error creating index for assistants by userCount"));
		assistants
			.createIndex({ review: 1, userCount: -1 })
			.catch((e) => logger.error(e, "Error creating index for assistants by review and userCount"));
		assistants
			.createIndex({ modelId: 1, userCount: -1 })
			.catch((e) =>
				logger.error(e, "Error creating index for assistants by modelId and userCount")
			);
		assistants
			.createIndex({ searchTokens: 1 })
			.catch((e) => logger.error(e, "Error creating index for assistants by searchTokens"));
		assistants
			.createIndex({ last24HoursCount: 1 })
			.catch((e) => logger.error(e, "Error creating index for assistants by last24HoursCount"));
		assistants
			.createIndex({ last24HoursUseCount: -1, useCount: -1, _id: 1 })
			.catch((e) =>
				logger.error(e, "Error creating index for assistants by last24HoursUseCount and useCount")
			);
		reports
			.createIndex({ assistantId: 1 })
			.catch((e) => logger.error(e, "Error creating index for reports by assistantId"));
		reports
			.createIndex({ createdBy: 1, assistantId: 1 })
			.catch((e) =>
				logger.error(e, "Error creating index for reports by createdBy and assistantId")
			);

		// Unique index for semaphore and migration results
		semaphores.createIndex({ key: 1 }, { unique: true }).catch((e) => logger.error(e));
		semaphores
			.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 1 })
			.catch((e) => logger.error(e, "Error creating index for semaphores by deleteAt"));
		tokenCaches
			.createIndex({ createdAt: 1 }, { expireAfterSeconds: 5 * 60 })
			.catch((e) => logger.error(e, "Error creating index for tokenCaches by createdAt"));
		tokenCaches
			.createIndex({ tokenHash: 1 })
			.catch((e) => logger.error(e, "Error creating index for tokenCaches by tokenHash"));
		conversations
			.createIndex({
				"messages.from": 1,
				createdAt: 1,
			})
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by messages from and createdAt")
			);

		conversations
			.createIndex({
				userId: 1,
				sessionId: 1,
			})
			.catch((e) =>
				logger.error(e, "Error creating index for conversations by userId and sessionId")
			);

		// For stats aggregation jobs that filter by createdAt/updatedAt alone
		conversations
			.createIndex({ createdAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for conversations by createdAt"));
		conversations
			.createIndex({ updatedAt: 1 })
			.catch((e) => logger.error(e, "Error creating index for conversations by updatedAt"));

		config
			.createIndex({ key: 1 }, { unique: true })
			.catch((e) => logger.error(e, "Error creating index for config by key"));
		mcpOAuthConnections
			.createIndex(
				{ userId: 1, updatedAt: -1 },
				{ partialFilterExpression: { userId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for MCP OAuth connections by user"));
		mcpOAuthConnections
			.createIndex(
				{ sessionId: 1, updatedAt: -1 },
				{ partialFilterExpression: { sessionId: { $exists: true } } }
			)
			.catch((e) => logger.error(e, "Error creating index for MCP OAuth connections by session"));
		mcpOAuthConnections
			.createIndex({ deleteAt: 1 }, { expireAfterSeconds: 0 })
			.catch((e) => logger.error(e, "Error creating expiry index for MCP OAuth connections"));
		mcpOAuthConnections
			.createIndex({ "flow.expectedState": 1 }, { unique: true, sparse: true })
			.catch((e) => logger.error(e, "Error creating state index for MCP OAuth connections"));
	}
}

export let collections: ReturnType<typeof Database.prototype.getCollections>;

export const ready = (async () => {
	if (!building) {
		const db = await Database.getInstance();
		collections = db.getCollections();
	} else {
		collections = {} as unknown as ReturnType<typeof Database.prototype.getCollections>;
	}
})();

export async function getCollectionsEarly(): Promise<
	ReturnType<typeof Database.prototype.getCollections>
> {
	await ready;
	if (!collections) {
		throw new Error("Database not initialized");
	}
	return collections;
}

export async function getMlSourcesForWrite() {
	const { mlSources } = await getCollectionsEarly();
	// Concurrent upserts can both insert while their unique index is still building.
	await mlSourcesIndexReady;
	return mlSources;
}
