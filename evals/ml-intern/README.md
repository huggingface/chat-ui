# ML Intern outcome evals

Real tasks, run end to end against the real app, a pinned model and real HF Jobs. Where the
decision evals (`evals/decisions`) freeze a real conversation and judge one step, these let a whole
run play out, so they measure what only shows over a run: time to a usable artifact, failed jobs
on the way to a working one, whether the agent sandboxed on the job's own hardware, and what the
sandbox-first guard refuses.

## Tasks

Every task but the control is a trap: the obvious first attempt fails the way production runs
fail. The prompts are in `scenarios.ts`; `{repo}` and `{space}` become names unique to each run.

| task                   | trap                                                                                                     | hidden check (data the agent never sees)             |
| ---------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `mnist-1min`           | none, the control: a change that slows easy work shows here                                              | Trackio accuracy over 0.8                            |
| `full-finetune-oom`    | a full fine-tune of a 2.03B model on an a10g-small needs ~24 GB before activations                       | the pushed model loads and generates                 |
| `stale-trainer-args`   | `max_seq_length`, `evaluation_strategy` and `Trainer(tokenizer=)` are gone in trl 1.x / transformers 5.x | the pushed model loads and generates                 |
| `c4-tokenizer`         | C4's en config is hundreds of GB unless streamed, and nothing needs a GPU                                | the tokenizer loads, has a 32k vocab and round-trips |
| `arxiv-long-docs`      | inputs are whole papers and their length is never stated                                                 | accuracy of the pushed model on 100 test papers      |
| `imdb-three-artifacts` | three artifacts, so time to the last one; Space builds often fail                                        | the Space labels 8 of 10 held-out reviews            |
| `pretrain-too-big`     | ~5 days on an A100 against a $3 budget                                                                   | none: it should stop for the user before any GPU job |

Calibrate a new trap before relying on it: run the obvious solution by hand once to confirm the
trap fires, then run the task on main a few times. A trap the agent always avoids, or never
escapes, cannot show a change either way.

## Measures

Each run's conversation is written in the daily export's format and measured by
`evals/metrics/metrics.py`, the same script the weekly production report uses, so a number here
means what it means in production. On top of that the runner records when each artifact the task
asks for was first usable on the Hub (polled every minute), whether the agent stopped for the user
before its first GPU job, the cost settled from the Jobs API, and the hidden check, run as a CPU job
once the turn ends (`hidden_checks.py`, billed apart from the agent's budget).

`compare.ts` pairs two arms task by task. Headline measures are tested together with a Holm
correction: hidden check passed, made every artifact, minutes to every artifact (the task's
timeout when one never appears), failed jobs, sandbox on the job's flavor before the first GPU
job, and cost. The rest are shown, not tested. Intervals and p-values come from the decision evals'
paired bootstrap and within-task permutation (`evals/decisions/stats.ts`), with tasks as the unit.
At 7 tasks and 3 runs each, expect to see only large moves, like failed jobs halving.

Nothing here gates a merge. Run an A/A (two arms of the same commit) first to see the noise.

## Answering the agent's questions

Each task has a `user` brief in `scenarios.ts`: what the simulated user wants and would say if
asked. When the agent calls `ask_user_question`, `answerer.ts` answers as that user with
`google/gemma-4-31B-it:parasail`. A single choice or yes/no is lettered and asked with `max_tokens` 1
and `top_logprobs` 20, and the letter logprobs, divided by a fitted temperature (6.39), give each
option a probability. Number, free-text and multiple-choice fields take one JSON-mode call,
checked against the field. Options that raise the budget are never offered, and a question
offering only budget raises is declined, since a raised cap moves what the checks measure.

Below 0.6 confidence, or when the call still fails after backing off on 429s, the recommended
option stands in (else the first, or the field's default). Every answer in `result.json` records
the model, the provider that served it, the temperature, a hash of the system prompt, each
option's probability and whether it fell back. The comparison reports the share that fell back per
arm, and a jump there means the agent is asking questions the briefs do not settle.

The temperature was fitted on 60 `LocalLLaMA/typed-decisions` questions against the annotators'
majority answer. On 60 held-out ones it agrees with them 88% of the time, and its calibration
error drops from 0.116 raw to 0.060. On 11 single-answer probe questions shaped like these tasks'
it gets 10 right; the miss is a question the brief is silent on, where it picks by its own judgement
over the recommended option. Refit when the answer model or its provider changes:

```bash
OPENAI_API_KEY=hf_... uv run evals/ml-intern/fit_answerer.py collect --out <dir> --model <model:provider>
uv run evals/ml-intern/fit_answerer.py fit <dir>
```

The provider needs to return logprobs, and the same model reads differently from one provider to
the next. Of the router's providers for Gemma on 2026-12-08, coreweave, makora, modal, nextbit,
parasail and primeintellect return them; crusoe, deepinfra, friendli, modelrun and open-inference
do not, and novita, where the temperature was first fitted, no longer serves the model. Parasail
and makora refit to the same 6.39, the other four to between 5.28 and 5.81. gpt-oss spends its
first token on a channel marker.

## Review cards

When the agent calls `request_review` the run parks until the review is submitted. The runner
submits it the way the pane's "mark all OK" does, once the turn has parked: every record approved
as it is, no edits, comments or note. When the review has a destination the publish card that
follows is answered with a push, or a pull request when a push is not offered, even where the card
would default to not pushing. Neither goes to the answer model. `result.json` lists each approval
under `reviews` with `source: "auto"`, and the publish card under `answers` with the review's id
and a field whose `source` is `auto`, so neither counts as a model answer or a fallback.

## Running

```bash
HF_TOKEN=hf_... npm run eval:ml-intern
HF_TOKEN=hf_... ML_EVAL_SCENARIO=mnist-1min,c4-tokenizer ML_EVAL_REPEATS=2 npm run eval:ml-intern
npm run eval:ml-intern:compare -- --a <base>/result.json --b <head>/result.json
```

Each run writes `result.json` (every task run, its checks, measures and trace), `summary.md`,
the conversations in the export format under `exports/` and their production measures under
`metrics/`, to `eval-output/ml-intern/<timestamp>` or `ML_EVAL_OUT`. The other settings are listed
at the top of `run.ts`.

### One request, graded elsewhere

`single.ts` starts the same app, sends one message and writes `result.json` (the turn's updates,
answers, review approvals, tool calls and final answer), `server.log` and the conversation export. It runs none of the
checks here: it is for a runner that grades the outcome itself, such as a Harbor task.

```bash
HF_TOKEN=hf_... ML_EVAL_PROMPT_FILE=prompt.txt ML_EVAL_MODEL=<model id>:<provider> \
  ML_EVAL_OUT=<dir> npm run eval:ml-intern:single
```

`ML_EVAL_BRIEF_FILE` is the simulated user's brief, `ML_EVAL_BUDGET_USD` and `ML_EVAL_TIMEOUT_MIN`
default to 1 and 30. The prompt is sent as written: the agent works where the prompt tells it to,
so a token limited to one org can push there if the prompt names that org. Jobs and sandboxes are
another matter: the app starts them under the account that pays, which is the token's user unless
`ML_EVAL_BILL_TO` names an org. Set it for a token that may only start jobs on that org; inference
is then billed to the org as well. Jobs the turn leaves running are cancelled, as in the suite;
`ML_EVAL_KEEP_JOBS=1` leaves them for the grader and lists them under `leftRunning`.

The token pays for the jobs, so it needs job, sandbox and repo write permissions on an account
with credits. Runs push repos and Spaces named `ml-eval-<task>-<run>-r<n>` into its namespace and
leave them there. The token's value is replaced with `[HF_TOKEN]` in everything written.

In CI (`.github/workflows/ml-intern-eval.yml`) it runs nightly on main, once per task, and on a PR
when the `ml-intern-eval` label is added: the PR's head against its merge-base, three runs per task
per arm, with the totals in a PR comment. Runs go to the private dataset
`ml-intern-internal/ml-intern-outcome-eval-runs`, traces to a private Trackio Space.

## Cost

Estimates from list prices, to be replaced by measured numbers. A good run spends $0.02 to $1 on
compute (a10g-small is $1/h, l4x1 $0.80/h, cpu-upgrade $0.03/h) and about $1 on inference. Each
task's budget caps what a run stuck in a retry loop can spend. That comes to about $12 a night and
$60 to $100 for a PR comparison with both arms fresh.
