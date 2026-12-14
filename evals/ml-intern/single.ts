/**
 * run one request against ml intern and write what happened, for a runner that grades it itself
 *
 * env, on top of HF_TOKEN, OPENAI_*, ML_EVAL_PORT, ML_EVAL_SKIP_BUILD, ML_EVAL_OUT and ML_EVAL_BILL_TO
 * from run.ts
 *   ML_EVAL_PROMPT_FILE    required, the message to send
 *   ML_EVAL_BRIEF_FILE     what the simulated user wants and would say if asked
 *   ML_EVAL_MODEL          required, <router model id>:<provider>
 *   ML_EVAL_BUDGET_USD     default 1
 *   ML_EVAL_TIMEOUT_MIN    default 30
 *   ML_EVAL_KEEP_JOBS      1 leaves jobs the turn left running for the grader, default cancels them
 *
 * exits 0 once result.json is written, however the turn ended
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import {
	AppClient,
	exportConversations,
	log,
	redact,
	requireEnv,
	runScenario,
	seedSession,
	startApp,
	startMongo,
} from "./run.ts";
import type { Scenario } from "./scenarios.ts";

function required(name: string): string {
	const value = process.env[name];
	if (!value) {
		console.error(`${name} is required`);
		process.exit(2);
	}
	return value;
}

async function main() {
	requireEnv();
	const prompt = readFileSync(required("ML_EVAL_PROMPT_FILE"), "utf8").trim();
	const briefFile = process.env.ML_EVAL_BRIEF_FILE;
	const model = required("ML_EVAL_MODEL");
	const split = model.lastIndexOf(":");
	if (split < 1) throw new Error(`ML_EVAL_MODEL must be <model id>:<provider>, got ${model}`);
	const outDir = required("ML_EVAL_OUT");
	mkdirSync(outDir, { recursive: true });

	const scenario: Scenario = {
		name: "single",
		prompt,
		model: { id: model.slice(0, split), provider: model.slice(split + 1) },
		budgetUsd: Number(process.env.ML_EVAL_BUDGET_USD ?? 1),
		timeoutMinutes: Number(process.env.ML_EVAL_TIMEOUT_MIN ?? 30),
		user: briefFile ? readFileSync(briefFile, "utf8").trim() : "",
		artifacts: [],
		checks: () => [],
	};

	const mongo = await startMongo();
	let app: ChildProcess | undefined;
	try {
		const mongoUrl = mongo.getUri();
		const seeded = await seedSession(mongoUrl);
		log(`running as ${seeded.username} on ${model}`);
		app = await startApp(mongoUrl, [scenario], join(outDir, "server.log"));
		// identity names keep a literal {repo} or {space} in the prompt
		const record = await runScenario(
			new AppClient(seeded.cookie),
			scenario,
			0,
			{ repo: "{repo}", space: "{space}" },
			{ keepJobs: process.env.ML_EVAL_KEEP_JOBS === "1" }
		);
		await exportConversations(mongoUrl, [record.conversationId], join(outDir, "exports"));
		writeFileSync(join(outDir, "result.json"), redact(JSON.stringify(record, null, 2)));
		log(`turn ${record.outcome.turnStatus}, wrote ${join(outDir, "result.json")}`);
	} finally {
		app?.kill("SIGTERM");
		await mongo.stop();
	}
	process.exit(0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
