#!/usr/bin/env node
// A stand-in for the GitHub CLI that answers from bench/scenarios.json, so a
// benchmark sees the same data on every run with no network. Covers the gh
// commands an agent uses to inspect a PR. Calls it can't answer are logged to
// $FAKE_GH_LOG with "unhandled": true and fail the way gh would.

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(process.env.FAKE_GH_DATA ?? join(here, "scenarios.json"), "utf8"));
const [OWNER, REPO] = data.repo.split("/");
const argv = process.argv.slice(2);

function log(entry) {
	if (process.env.FAKE_GH_LOG) appendFileSync(process.env.FAKE_GH_LOG, `${JSON.stringify({ argv, ...entry })}\n`);
}

function fail(message, code = 1, unhandled = false) {
	log({ ok: false, unhandled, message });
	process.stderr.write(`${message}\n`);
	process.exit(code);
}

function done(value, jq) {
	log({ ok: true });
	let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
	if (jq) {
		const r = spawnSync("jq", ["-r", jq], { input: typeof value === "string" ? value : JSON.stringify(value), encoding: "utf8" });
		if (r.status !== 0) fail(r.stderr.trim() || "jq failed");
		text = r.stdout.replace(/\n$/, "");
	}
	process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
	process.exit(0);
}

// ---- flag parsing ----------------------------------------------------------
const flags = {};
const positional = [];
const VALUE_FLAGS = new Set(["-R", "--repo", "--json", "-q", "--jq", "-f", "-F", "--raw-field", "--field", "-X", "--method", "--job", "-t", "--template", "-H", "--header", "-L", "--limit", "--state", "-s", "--search", "--author", "--base", "-B", "--head", "--workflow", "-w", "--branch", "-b", "--commit", "-c", "--hostname"]);
for (let i = 0; i < argv.length; i++) {
	const a = argv[i];
	if (a.startsWith("--") && a.includes("=")) {
		const [k, v] = a.split(/=(.*)/s);
		(flags[k] ??= []).push(v);
	} else if (VALUE_FLAGS.has(a)) {
		(flags[a] ??= []).push(argv[++i]);
	} else if (a.startsWith("-") && a !== "-") {
		(flags[a] ??= []).push(true);
	} else positional.push(a);
}
const flag = (...names) => names.map((n) => flags[n]?.at(-1)).find((v) => v !== undefined);
const jq = flag("-q", "--jq");

function checkRepo(repoArg) {
	if (repoArg && repoArg.replace(/^https:\/\/github\.com\//, "") !== data.repo) fail(`GraphQL: Could not resolve to a Repository with the name '${repoArg}'. (repository)`);
}

function findPr(ref) {
	if (ref === undefined) fail("no pull requests found for branch", 1);
	const m = String(ref).match(/(?:pull\/|#)?(\d+)$/);
	const urlRepo = String(ref).match(/github\.com\/([^/]+\/[^/]+)\/pull\//)?.[1];
	if (urlRepo) checkRepo(urlRepo);
	const pr = m && data.prs.find((p) => p.number === Number(m[1]));
	if (!pr) fail(`GraphQL: Could not resolve to a PullRequest with the number of ${ref}. (repository.pullRequest)`);
	return pr;
}

// ---- data shapes -----------------------------------------------------------
const ts = (n) => new Date(Date.UTC(2026, 10, 30, 12, 0, n)).toISOString();
const runUrl = (c) => `https://github.com/${data.repo}/actions/runs/${c.runId}/job/${c.jobId}`;
const prUrl = (pr) => `https://github.com/${data.repo}/pull/${pr.number}`;
const checkState = (c) => (c.status && c.status !== "COMPLETED" ? c.status : c.conclusion);
const codexBody = (c) =>
	`<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: { commit_sha: c.codex.commit ?? null, ...c.codex }, security_review: { status: null } })} -->\n\n<details><summary><strong>Codex Review Summary</strong>: ✅ Completed</summary>\nThis comment shows the latest Codex review activity.\n</details>`;
const commentBody = (pr, c) => (c.codex ? codexBody({ ...c, codex: { commit: pr.sha, ...c.codex } }) : c.body);
const threadId = (pr, i) => pr.number * 1000 + i;

function checkRunNode(c) {
	return {
		__typename: "CheckRun",
		name: c.name,
		status: c.status ?? "COMPLETED",
		conclusion: c.status && c.status !== "COMPLETED" ? null : c.conclusion,
		detailsUrl: c.bot ? "https://cursor.com/docs/bugbot" : runUrl(c),
		databaseId: c.jobId ?? 0,
		title: c.bot ? "Bugbot Review" : null,
		summary: null,
		checkSuite: { workflowRun: c.runId ? { databaseId: c.runId } : null },
	};
}

function rollupState(pr) {
	const states = pr.checks.map(checkState);
	if (states.some((s) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(s))) return "FAILURE";
	if (states.some((s) => ["IN_PROGRESS", "QUEUED", "PENDING"].includes(s))) return "PENDING";
	return "SUCCESS";
}

function graphqlPr(pr) {
	return {
		number: pr.number,
		title: pr.title,
		url: prUrl(pr),
		state: pr.state,
		isDraft: pr.draft,
		mergeable: pr.mergeable,
		mergeStateStatus: pr.mergeState,
		reviewDecision: pr.reviewDecision,
		headRefName: pr.head,
		baseRefName: pr.base,
		headRefOid: pr.sha,
		additions: pr.additions,
		deletions: pr.deletions,
		changedFiles: pr.files,
		mergedAt: pr.mergedAt ?? null,
		mergedBy: pr.mergedBy ? { login: pr.mergedBy } : null,
		mergeCommit: pr.mergeCommit ? { oid: pr.mergeCommit } : null,
		isInMergeQueue: !!pr.mergeQueue,
		autoMergeRequest: pr.autoMerge ? { mergeMethod: pr.autoMerge.method, enabledBy: { login: pr.autoMerge.by } } : null,
		reviewRequests: { nodes: (pr.requested ?? []).map((r) => ({ requestedReviewer: r.includes("/") ? { __typename: "Team", slug: r.split("/")[1], organization: { login: r.split("/")[0] }, name: r.split("/")[1] } : { __typename: "User", login: r } })) },
		author: { login: pr.author },
		labels: { nodes: pr.labels.map((name) => ({ name })) },
		reviewThreads: {
			nodes: pr.threads.map((t, i) => ({
				id: `PRRT_${threadId(pr, i)}`,
				isResolved: !!t.resolved,
				isOutdated: !!t.outdated,
				path: t.path,
				line: t.line,
				originalLine: t.line,
				comments: {
					totalCount: 1 + (t.replies ?? 0),
					nodes: [
						{ databaseId: threadId(pr, i), author: { login: t.author }, body: t.body, url: `${prUrl(pr)}#discussion_r${threadId(pr, i)}` },
						...Array.from({ length: t.replies ?? 0 }, () => ({ author: { login: pr.author }, body: "Will look at this.", url: `${prUrl(pr)}#discussion_r${threadId(pr, i)}1` })),
					],
				},
			})),
		},
		reviews: { nodes: pr.reviews.map((r) => ({ author: { login: r.author }, state: r.state, body: r.body, commit: { oid: r.commit ?? pr.sha } })) },
		comments: { nodes: pr.comments.map((c) => ({ author: { login: c.author }, body: commentBody(pr, c) })) },
		commits: { nodes: [{ commit: { oid: pr.sha, statusCheckRollup: { state: rollupState(pr), contexts: { nodes: pr.checks.map(checkRunNode) } } } }] },
	};
}

function prViewJson(pr) {
	const g = graphqlPr(pr);
	return {
		...g,
		author: { login: pr.author, is_bot: false },
		labels: pr.labels.map((name) => ({ name })),
		reviews: g.reviews.nodes.map((r) => ({ ...r, submittedAt: ts(5) })),
		latestReviews: g.reviews.nodes,
		comments: g.comments.nodes.map((c) => ({ ...c, createdAt: ts(6) })),
		statusCheckRollup: pr.checks.map((c) => ({
			__typename: "CheckRun",
			name: c.name,
			status: c.status ?? "COMPLETED",
			conclusion: c.status && c.status !== "COMPLETED" ? "" : c.conclusion,
			detailsUrl: c.bot ? "https://cursor.com/docs/bugbot" : runUrl(c),
			workflowName: c.bot ? "" : "CI",
			startedAt: ts(1),
			completedAt: ts(2),
		})),
		commits: [{ oid: pr.sha, messageHeadline: pr.title }],
		files: Array.from({ length: pr.files }, (_, i) => ({ path: `src/file${i + 1}.ts`, additions: 1, deletions: 1 })),
		body: `${pr.title}.`,
		reviewRequests: (pr.requested ?? []).map((r) => (r.includes("/") ? { __typename: "Team", slug: r.split("/")[1], name: r.split("/")[1] } : { __typename: "User", login: r })),
		autoMergeRequest: pr.autoMerge ? { mergeMethod: pr.autoMerge.method, enabledBy: { login: pr.autoMerge.by } } : null,
		closed: pr.state !== "OPEN",
		createdAt: ts(0),
		updatedAt: ts(9),
	};
}

function restPull(pr) {
	return {
		number: pr.number,
		html_url: prUrl(pr),
		title: pr.title,
		state: pr.state === "OPEN" ? "open" : "closed",
		draft: pr.draft,
		merged: pr.state === "MERGED",
		merged_at: pr.mergedAt ?? null,
		merged_by: pr.mergedBy ? { login: pr.mergedBy } : null,
		merge_commit_sha: pr.mergeCommit ?? null,
		mergeable: pr.mergeable === "MERGEABLE" ? true : pr.mergeable === "CONFLICTING" ? false : null,
		mergeable_state: pr.mergeState.toLowerCase(),
		user: { login: pr.author },
		head: { ref: pr.head, sha: pr.sha },
		base: { ref: pr.base },
		labels: pr.labels.map((name) => ({ name })),
		additions: pr.additions,
		deletions: pr.deletions,
		changed_files: pr.files,
		body: `${pr.title}.`,
	};
}

const restCheckRun = (c) => ({
	id: c.jobId ?? 0,
	name: c.name,
	status: (c.status ?? "COMPLETED").toLowerCase(),
	conclusion: c.status && c.status !== "COMPLETED" ? null : c.conclusion.toLowerCase(),
	html_url: c.bot ? "https://cursor.com/docs/bugbot" : runUrl(c),
	details_url: c.bot ? "https://cursor.com/docs/bugbot" : runUrl(c),
	output: { title: c.bot ? "Bugbot Review" : null, summary: null },
});

function jobLog(c) {
	const lines = ["##[group]Run actions/checkout@v4", "Syncing repository: acme/shop", "##[endgroup]", ...Array.from({ length: 25 }, (_, i) => `setup step ${i + 1}`), ...(c.log ?? ["ok"])];
	return lines.map((l, i) => `${ts(i).replace("Z", "0000Z")} ${l}`).join("\n");
}

function pick(obj, fields) {
	if (!fields) return obj;
	return Object.fromEntries(fields.split(",").map((f) => [f.trim(), obj[f.trim()]]));
}

// ---- commands --------------------------------------------------------------
const [cmd, sub] = positional;

if (cmd === "auth" && sub === "status") done("github.com\n  ✓ Logged in to github.com account bench (keyring)");
if (cmd === "repo" && sub === "view") done(pick({ nameWithOwner: data.repo, name: REPO, owner: { login: OWNER }, url: `https://github.com/${data.repo}` }, flag("--json")), jq);

if (cmd === "pr") {
	checkRepo(flag("-R", "--repo"));
	if (sub === "list") {
		const state = (flag("--state", "-s") ?? "open").toUpperCase();
		const list = data.prs.filter((p) => state === "ALL" || p.state === state).map(prViewJson);
		if (flag("--json")) done(list.map((p) => pick(p, flag("--json"))), jq);
		done(list.map((p) => `${p.number}\t${p.title}\t${p.headRefName}\t${p.state}`).join("\n"));
	}
	const pr = findPr(positional[2]);
	if (sub === "view") {
		if (flag("--json")) done(pick(prViewJson(pr), flag("--json")), jq);
		if (flags["--comments"]) done(pr.comments.map((c) => `${c.author} commented\n${commentBody(pr, c)}`).join("\n\n") || "No comments");
		done(`${pr.title} #${pr.number}\n${pr.state}${pr.draft ? " (draft)" : ""} • ${pr.author} wants to merge into ${pr.base} from ${pr.head} • +${pr.additions} -${pr.deletions}\nLabels: ${pr.labels.join(", ")}\nReviewers: ${pr.reviews.map((r) => `${r.author} (${r.state})`).join(", ")}\n\n  ${pr.title}.\n\nView this pull request on GitHub: ${prUrl(pr)}`);
	}
	if (sub === "checks") {
		const rows = pr.checks.map((c) => {
			const s = checkState(c);
			const bucket = s === "SUCCESS" ? "pass" : ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED"].includes(s) ? "fail" : ["SKIPPED", "NEUTRAL"].includes(s) ? "skipping" : "pending";
			return { name: c.name, state: s, bucket, link: c.bot ? "https://cursor.com/docs/bugbot" : runUrl(c), workflow: c.bot ? "" : "CI", description: "", startedAt: ts(1), completedAt: ts(2) };
		});
		if (flag("--json")) done(rows.map((r) => pick(r, flag("--json"))), jq);
		log({ ok: true });
		process.stdout.write(`${rows.map((r) => `${r.name}\t${r.bucket}\t1m2s\t${r.link}\t`).join("\n")}\n`);
		process.exit(rows.some((r) => r.bucket === "fail") ? 1 : rows.some((r) => r.bucket === "pending") ? 8 : 0);
	}
	if (sub === "diff") done(`diff --git a/src/file1.ts b/src/file1.ts\n--- a/src/file1.ts\n+++ b/src/file1.ts\n@@ -1 +1 @@\n-old\n+new`);
	fail(`unknown command "pr ${sub}" in this fake gh`, 1, true);
}

if (cmd === "run") {
	checkRepo(flag("-R", "--repo"));
	if (sub === "list") {
		const runs = [...new Set(data.prs.flatMap((p) => p.checks.filter((c) => c.runId).map((c) => JSON.stringify({ databaseId: c.runId, headBranch: p.head, headSha: p.sha, workflowName: "CI", status: p.checks.some((x) => x.status && x.status !== "COMPLETED") ? "in_progress" : "completed", conclusion: rollupState(p).toLowerCase(), url: `https://github.com/${data.repo}/actions/runs/${c.runId}` }))))].map((s) => JSON.parse(s));
		const branch = flag("-b", "--branch");
		const commit = flag("-c", "--commit");
		const list = runs.filter((r) => (!branch || r.headBranch === branch) && (!commit || r.headSha.startsWith(commit)));
		if (flag("--json")) done(list.map((r) => pick(r, flag("--json"))), jq);
		done(list.map((r) => `${r.conclusion}\t${r.workflowName}\t${r.headBranch}\t${r.databaseId}`).join("\n"));
	}
	if (sub === "view") {
		const target = positional[2] ?? "";
		const jobArg = flag("--job") ?? target.match(/\/job\/(\d+)/)?.[1];
		const runId = Number(target.match(/(?:runs\/)?(\d+)/)?.[1]);
		const owner = data.prs.find((p) => p.checks.some((c) => c.runId === runId || (jobArg && c.jobId === Number(jobArg))));
		if (!owner) fail(`could not find any workflow run with ID ${target}`);
		const jobs = owner.checks.filter((c) => c.runId && (!jobArg || c.jobId === Number(jobArg)));
		if (flags["--log-failed"] || flags["--log"]) {
			const pickJobs = flags["--log-failed"] ? jobs.filter((c) => checkState(c) === "FAILURE") : jobs;
			done(pickJobs.map((c) => jobLog(c).split("\n").map((l) => `${c.name}\tUNKNOWN STEP\t${l}`).join("\n")).join("\n"));
		}
		const view = { databaseId: runId, status: rollupState(owner) === "PENDING" ? "in_progress" : "completed", conclusion: rollupState(owner).toLowerCase(), headBranch: owner.head, headSha: owner.sha, workflowName: "CI", url: `https://github.com/${data.repo}/actions/runs/${runId}`, jobs: jobs.map((c) => ({ databaseId: c.jobId, name: c.name, status: (c.status ?? "COMPLETED").toLowerCase(), conclusion: (c.conclusion ?? "").toLowerCase(), url: runUrl(c) })) };
		if (flag("--json")) done(pick(view, flag("--json")), jq);
		done(`${view.conclusion} ${owner.head} CI · ${runId}\n\nJOBS\n${view.jobs.map((j) => `${j.conclusion === "success" ? "✓" : j.conclusion === "failure" ? "X" : "*"} ${j.name} in 1m2s (ID ${j.databaseId})`).join("\n")}`);
	}
	fail(`unknown command "run ${sub}" in this fake gh`, 1, true);
}

if (cmd === "api") {
	const fields = Object.fromEntries([...(flags["-f"] ?? []), ...(flags["-F"] ?? []), ...(flags["--raw-field"] ?? []), ...(flags["--field"] ?? [])].map((f) => f.split(/=(.*)/s)));
	const endpoint = String(positional[1] ?? "").replace(/^\//, "").replace(/^https:\/\/api\.github\.com\//, "");

	if (endpoint === "graphql") {
		const q = String(fields.query ?? "");
		// Read each argument where the query uses it: a literal, or a $variable passed with -f/-F under any name.
		const arg = (re) => {
			const m = q.match(re);
			if (!m) return undefined;
			return m[1].startsWith("$") ? fields[m[1].slice(1)] : m[1].replace(/^"|"$/g, "");
		};
		const owner = arg(/repository\([^)]*owner:\s*("[^"]+"|\$\w+)/);
		const name = arg(/repository\([^)]*name:\s*("[^"]+"|\$\w+)/);
		const number = Number(arg(/pullRequest\(\s*number:\s*(\d+|\$\w+)/));
		if (`${owner}/${name}` !== data.repo) fail(`GraphQL: Could not resolve to a Repository with the name '${owner}/${name}'.`);
		const pr = data.prs.find((p) => p.number === number);
		if (!pr) fail(`GraphQL: Could not resolve to a PullRequest with the number of ${number}.`);
		done({ data: { repository: { pullRequest: graphqlPr(pr) } } }, jq);
	}

	const m = endpoint.match(/^repos\/([^/]+\/[^/]+)\/(.*)$/);
	if (!m) fail(`gh: Not Found (HTTP 404)`, 1, true);
	if (m[1] !== data.repo) fail("gh: Not Found (HTTP 404)");
	const path = m[2].replace(/\?.*$/, "");
	let r;
	const prNum = Number(path.match(/^(?:pulls|issues)\/(\d+)/)?.[1]);
	const pr = prNum ? data.prs.find((p) => p.number === prNum) : undefined;
	if (prNum && !pr) fail("gh: Not Found (HTTP 404)");

	if ((r = path.match(/^pulls\/\d+$/))) done(restPull(pr), jq);
	if ((r = path.match(/^pulls\/\d+\/reviews$/))) done(pr.reviews.map((x, i) => ({ id: i + 1, user: { login: x.author }, state: x.state, body: x.body, commit_id: x.commit ?? pr.sha, submitted_at: ts(5) })), jq);
	if ((r = path.match(/^pulls\/\d+\/comments$/)))
		done(pr.threads.map((t, i) => ({ id: threadId(pr, i), user: { login: t.author }, body: t.body, path: t.path, line: t.line, html_url: `${prUrl(pr)}#discussion_r${threadId(pr, i)}`, created_at: ts(4) })), jq);
	if ((r = path.match(/^(?:issues|pulls)\/\d+\/comments$/)) || (r = path.match(/^issues\/\d+\/comments$/)))
		done(pr.comments.map((c, i) => ({ id: i + 1, user: { login: c.author }, body: commentBody(pr, c), created_at: ts(6) })), jq);
	if ((r = path.match(/^pulls\/\d+\/requested_reviewers$/)))
		done({ users: (pr.requested ?? []).filter((x) => !x.includes("/")).map((login) => ({ login })), teams: (pr.requested ?? []).filter((x) => x.includes("/")).map((x) => ({ slug: x.split("/")[1] })) }, jq);
	if ((r = path.match(/^compare\/(.+)\.\.\.(.+)$/))) {
		const head = decodeURIComponent(r[2]);
		const owner = data.prs.find((p) => p.head === head);
		if (!owner) fail("gh: Not Found (HTTP 404)");
		done({ status: owner.behindBy ? "diverged" : "ahead", ahead_by: 2, behind_by: owner.behindBy ?? 0, total_commits: 2 }, jq);
	}
	if ((r = path.match(/^pulls\/\d+\/files$/))) done(Array.from({ length: pr.files }, (_, i) => ({ filename: `src/file${i + 1}.ts`, additions: 1, deletions: 1, status: "modified" })), jq);
	if ((r = path.match(/^pulls\/\d+\/commits$/))) done([{ sha: pr.sha, commit: { message: pr.title } }], jq);
	if ((r = path.match(/^commits\/([0-9a-f]+)\/(check-runs|status|statuses|check-suites)$/))) {
		const owner = data.prs.find((p) => p.sha.startsWith(r[1]));
		if (!owner) fail("gh: Not Found (HTTP 404)");
		if (r[2] === "check-runs") done({ total_count: owner.checks.length, check_runs: owner.checks.map(restCheckRun) }, jq);
		if (r[2] === "status" || r[2] === "statuses") done(r[2] === "status" ? { state: "success", statuses: [] } : [], jq);
		done({ total_count: 1, check_suites: [{ status: "completed", conclusion: rollupState(owner).toLowerCase() }] }, jq);
	}
	if ((r = path.match(/^actions\/jobs\/(\d+)\/logs$/))) {
		const c = data.prs.flatMap((p) => p.checks).find((x) => x.jobId === Number(r[1]));
		if (!c) fail("gh: Not Found (HTTP 404)");
		done(jobLog(c));
	}
	if ((r = path.match(/^actions\/jobs\/(\d+)$/))) {
		const c = data.prs.flatMap((p) => p.checks).find((x) => x.jobId === Number(r[1]));
		if (!c) fail("gh: Not Found (HTTP 404)");
		done({ id: c.jobId, run_id: c.runId, name: c.name, status: (c.status ?? "COMPLETED").toLowerCase(), conclusion: c.conclusion?.toLowerCase() ?? null, html_url: runUrl(c), steps: [{ name: c.name, conclusion: c.conclusion?.toLowerCase() ?? null }] }, jq);
	}
	if ((r = path.match(/^actions\/runs\/(\d+)\/jobs$/))) {
		const jobs = data.prs.flatMap((p) => p.checks).filter((x) => x.runId === Number(r[1]));
		done({ total_count: jobs.length, jobs: jobs.map((c) => ({ id: c.jobId, name: c.name, status: (c.status ?? "COMPLETED").toLowerCase(), conclusion: c.conclusion?.toLowerCase() ?? null, html_url: runUrl(c) })) }, jq);
	}
	if ((r = path.match(/^check-runs\/(\d+)\/annotations$/))) {
		const c = data.prs.flatMap((p) => p.checks).find((x) => x.jobId === Number(r[1]));
		done(c?.log ? [{ annotation_level: "failure", path: ".github", start_line: 1, message: c.log.at(-1) }] : [], jq);
	}
	fail(`gh: Not Found (HTTP 404) [fake gh has no mock for ${endpoint}]`, 1, true);
}

fail(`unknown command "${positional.join(" ")}" in this fake gh`, 1, true);
