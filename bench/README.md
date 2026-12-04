# pr_glance benchmark

Measures what `pr_glance` changes when an agent answers "is this PR ready to merge, and if not, what's blocking it?": time, model requests, tool calls, tokens, cost, and whether the answer is right.

Everything runs against a fake GitHub, so the numbers can be reproduced: every run sees the same PRs, logs and comments, with no network calls and nothing changing between runs.

## Results

Run on 2026-12-03: 48 runs (6 PRs × 2 arms × 4 runs) on `claude-code/claude-sonnet-5-5`, graded by `claude-code/claude-haiku-5-5`. Prices used for cost: $5/M input, $25/M output, $0.50/M cache reads, $6.25/M cache writes.

| Median per run | Without | With `pr_glance` | Change | 95% CI of mean change |
|---|---|---|---|---|
| Active time | 6.2s | 4.3s | −30% | −38% to −27% |
| Model time | 6.1s | 4.3s | −30% | −38% to −27% |
| Model requests | 2 | 2 | 0% | −27% to −5% |
| Tool calls | 2 | 1 | −50% | −53% to −31% |
| `gh` calls | 3 | 1.5 | −50% | −62% to −30% |
| Total tokens | 10,076 | 7,299 | −28% | −45% to −23% |
| Output tokens | 531 | 295 | −44% | −51% to −44% |
| Cost, no caching | $0.061 | $0.042 | −30% | −45% to −27% |
| Cost, with caching | $0.033 | $0.011 | −67% | −71% to −65% |

| Accuracy | Without | With `pr_glance` |
|---|---|---|
| Ready/not-ready verdict right | 83% | 100% |
| Key facts stated | 92% | 99% |
| Claims contradicting the key, per run | 0.29 | 0.04 |

| PR | Without: tokens · time · facts | With: tokens · time · facts |
|---|---|---|
| #101 failing test | 15,484 · 7.4s · 6.0/6 | 7,387 · 4.3s · 5.8/6 |
| #102 review threads and bots | 12,429 · 6.9s · 8.0/8 | 7,576 · 4.7s · 8.0/8 |
| #103 approved but behind main | 9,329 · 5.6s · 2.8/4 | 7,198 · 4.2s · 4.0/4 |
| #104 draft, checks running | 8,884 · 5.8s · 4.0/4 | 7,218 · 3.8s · 4.0/4 |
| #105 conflicts and build error | 14,791 · 6.4s · 5.5/6 | 7,581 · 4.6s · 6.0/6 |
| #106 already merged | 8,483 · 4.8s · 2.8/3 | 7,088 · 3.4s · 3.0/3 |

What the numbers show:

- **`pr_glance` was more accurate.** All four runs without it got #103 wrong: they saw the branch was behind `main` but didn't find out by how much (the PR view doesn't include it), and one missed that auto-merge was on. `pr_glance` reports both, and all its runs got #103 right.
- **The saving grows with how much there is to dig through.** The PRs whose cause is in a job log (#101, #105) used about half the tokens with `pr_glance` (−52% and −49%), and #102, with three review threads to read, used 39% less. The simplest PRs saved 16–19%.
- **Every PR was faster**, by 25% to 42%.
- **`pr_glance` runs used 7,100 to 7,600 tokens whatever the PR**, since the tool's output is compact and its fixed size dominates. Without it, runs used 8,500 to 15,500 tokens, depending on how much the agent fetched.
- **The median number of model requests didn't change.** Most baseline runs batched their `gh` commands into one bash call, so both arms often took two requests. The baseline needed three or more requests on the harder PRs, which is where the mean change comes from.
- **The cached-cost gap overstates the saving.** 20 of the 24 runs with `pr_glance` read their whole prompt from Anthropic's cache and wrote nothing new to it, because two dozen near-identical runs kept it warm. In real use, prompts vary and the gap would be closer to the uncached figure.

### Earlier runs

- **First mock run** (before requested reviewers, auto-merge, commits behind and thread IDs were added): −32% time, −25% tokens, −67% `gh` calls, and the same accuracy in both arms. Adding those fields grew `pr_glance`'s runs by about 30 tokens.
- **Live test** on three real PRs, with longer logs and more comments: −52% input tokens and −52% time.

## How it works

### The PRs

[`scenarios.json`](scenarios.json) describes six made-up pull requests in a fake `acme/shop` repo, each covering a case an agent has to get right:

| PR | Situation |
|---|---|
| #101 | A test fails; the cause is in the job log (expected 3 retries, got 1) |
| #102 | Approved and green, but three unresolved threads from Codex, Cursor Bugbot and a human (plus one resolved thread that should be ignored) |
| #103 | Approved and green, but 4 commits behind `main`, with auto-merge on |
| #104 | Draft, with checks still running and queued |
| #105 | Merge conflicts, a TypeScript build error in the log, and changes requested |
| #106 | Already merged, so the answer should say who merged it and the merge commit |

Each PR has an answer key: whether it's ready to merge, and the facts a good answer should state (for #105: merge conflicts, changes requested by gina, build fails, `connectTimeout` doesn't exist on `PoolConfig`, `src/db/pool.ts:14`, the driver drops Node 18).

### The fake GitHub CLI

[`fake-gh.mjs`](fake-gh.mjs) stands in for `gh`. [`bin/gh`](bin/gh) puts it first on `PATH`, so both the agent's own shell commands and `pr_glance` call it. It builds every response from `scenarios.json`, so the arms can't see different data:

- `gh pr view` (text, `--json` with any fields, `--comments`), `gh pr checks` (text with gh's exit codes, `--json`), `gh pr list`, `gh pr diff`
- `gh run view` (`--log-failed`, `--log`, `--job`, `--json`) and `gh run list`
- `gh api` REST: pulls, reviews, review comments, issue comments, files, commits, check runs, job logs, run jobs, annotations
- `gh api graphql`, including queries the agent writes itself, as long as they ask for a pull request by owner, name and number
- `--jq`, passed through the real `jq`

Each call is logged. Calls it can't answer fail the way `gh` would and are listed in the report, so a gap in the fake shows up instead of quietly hurting the baseline.

### A run

[`run.mjs`](run.mjs) asks the same question for every PR in two arms:

- **without**: Pi with its built-in tools (bash, read and so on), so the agent uses `gh` itself
- **with**: the same, plus `-e src/index.ts`, which adds `pr_glance`

Every run is a fresh `pi -p` process with extension, skill, context-file and prompt-template discovery turned off and `--offline` set, so your own Pi setup doesn't leak in. The model is fixed per benchmark. The arms are interleaved and shuffled with a fixed seed, so neither always runs first.

### What's measured

[`report.mjs`](report.mjs) reads Pi's session file for each run rather than timing the process:

- **active time**: from the question to the final answer, leaving out Pi's startup
- **model time** and **tool time**: the sums of each request's and each tool call's `durationMs`
- **model requests**, **tool calls**, and **gh calls** (from the fake's log)
- **tokens**: input, cache reads, cache writes and output, summed over all requests
- **cost**, recomputed from the token counts at fixed prices in two ways, so it doesn't depend on what happened to be cached: with no caching (every input token at the full rate), and with caching (cache reads and writes at their own rates)

Each answer is then graded by a separate model (Haiku by default) that sees only the answer key and the answer, not which arm produced it. It marks each key fact as stated or not, says whether the ready/not-ready verdict is right, and counts claims that contradict the key. Extra correct detail doesn't count against an answer.

The report gives the median for each arm, the change, and a 95% bootstrap confidence interval for the mean change, computed from per-PR averages so one easy PR can't carry the result.

### Limits

- The PRs are synthetic. Real PRs have longer logs and more comments, which makes the gap larger: the earlier live test on three real PRs saved 52% of input tokens.
- The prompt asks one status question. When checking a PR is part of a longer task (fixing review comments, say), the saving is a smaller share of the total.
- Results are for one model. Rerun with `--model` to compare others.
- The fake answers the `gh` commands agents commonly use. A model that tries something unusual gets an error, which is listed in the report.

## Run it

```bash
node bench/run.mjs --model <provider/model> --reps 4
node bench/report.mjs bench/results/<timestamp>
```

Options for `run.mjs`:

| Option | Default | |
|---|---|---|
| `--model` | `claude-code/claude-sonnet-5-5` | Model for both arms |
| `--reps` | `3` | Runs per PR per arm |
| `--only` | all | Comma-separated PR numbers, e.g. `--only 101,105` |
| `--seed` | `1` | Shuffle seed |
| `--provider-ext` | none | Path to a Pi extension that provides the model (needed when discovery is off, e.g. a Claude Code subscription provider) |

Options for `report.mjs`: `--grade-model` (default `claude-code/claude-haiku-5-5`), `--provider-ext`, `--no-grade`.

Results go to `bench/results/<timestamp>/`, which is git-ignored: `plan.json`, the answers, every session file, the fake's call log, `report.json` and `report.md`.
