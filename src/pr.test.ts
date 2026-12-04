import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Gh, parseRef, prGlance } from "./pr.ts";

const fixture = JSON.parse(readFileSync(new URL("../test/fixture.json", import.meta.url), "utf8"));
const calls: string[][] = [];
const fakeGh: Gh = async (args) => {
	calls.push(args);
	if (args[1] === "graphql") return JSON.stringify(fixture.graphql);
	if (args[1].endsWith("/actions/jobs/77/logs")) return fixture.log;
	if (args[1] === "repos/acme/app/compare/main...retry-sync") return "3\n";
	throw new Error(`unexpected gh call: ${args.join(" ")}`);
};

test("parseRef reads URLs, owner/repo#n, repo#n and bare numbers", () => {
	assert.deepEqual(parseRef("https://github.com/acme/app/pull/42"), { owner: "acme", repo: "app", number: 42 });
	assert.deepEqual(parseRef("acme/app#42"), { owner: "acme", repo: "app", number: 42 });
	assert.deepEqual(parseRef("other#7", { owner: "acme", repo: "app" }), { owner: "acme", repo: "other", number: 7 });
	assert.deepEqual(parseRef("#7", { owner: "acme", repo: "app" }), { owner: "acme", repo: "app", number: 7 });
	assert.throws(() => parseRef("7"));
});

test("prGlance summarizes a PR", async () => {
	const out = await prGlance({ owner: "acme", repo: "app", number: 42 }, fakeGh);

	assert.match(out, /^acme\/app#42: Add a retry to the sync job/);
	assert.match(out, /merge: BEHIND \(MERGEABLE\) · review: CHANGES_REQUESTED · labels: backend/);
	assert.match(out, /waiting on: acme\/backend, erin · auto-merge on \(squash, by alice\) · 3 commits behind main/);
	assert.match(out, /discussion_r1 · thread PRRT_t0 · comment 5000/);
	assert.match(out, /checks: FAILURE · 2 ok, 2 failing, 1 running/);
	assert.match(out, /… deploy-preview \(in_progress\)/);
	assert.match(out, /✗ test \(failure\)/);
	assert.match(out, /✗ ci\/legacy \(error\)/);

	assert.match(out, /FAILED src\/sync\.test\.ts > retries/);
	assert.match(out, /##\[error\]Process completed with exit code 1\.$/m);
	assert.doesNotMatch(out, /cleanup noise|Post job cleanup|\x1b|2026-01-01T/);
	assert.ok(calls.some((a) => a[1].endsWith("/jobs/77/logs")));
	assert.ok(!calls.some((a) => a[1].includes("/jobs/79/")), "doesn't fetch logs for running jobs");

	assert.match(out, /unresolved threads: 2/);
	assert.match(out, /src\/sync\.ts:12 · chatgpt-codex-connector \(\+1 replies\): Retry loop never stops The loop has no max attempts\./);
	assert.match(out, /src\/old\.ts:7 \(outdated\) · bob: rename this/);
	assert.doesNotMatch(out, /fixed already/);
	assert.doesNotMatch(out, /P1 Badge|shields\.io/);

	assert.match(out, /bob: changes_requested on 1111111: needs a cap on retries/);
	assert.doesNotMatch(out, /carol/);
	assert.match(out, /dave: Can we ship this today\?/);

	assert.match(out, /codex: completed, unresolved findings, reviewed 1111111 not head/);
	assert.match(out, /bugbot: left comments \(1 issues\)/);
});

test("prGlance fetches logs for at most 3 failed jobs, in parallel", async () => {
	const pr = structuredClone(fixture.graphql);
	const node = pr.data.repository.pullRequest;
	node.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [1, 2, 3, 4, 5].map((n) => ({
		__typename: "CheckRun",
		name: `job${n}`,
		status: "COMPLETED",
		conclusion: "FAILURE",
		detailsUrl: `https://github.com/acme/app/actions/runs/9/job/${100 + n}`,
		databaseId: 100 + n,
	}));
	let inFlight = 0;
	let maxInFlight = 0;
	const fetched: number[] = [];
	const gh: Gh = async (args) => {
		if (args[1] === "graphql") return JSON.stringify(pr);
		if (args[1].includes("/compare/")) return "0\n";
		const id = Number(args[1].match(/jobs\/(\d+)\/logs/)?.[1]);
		inFlight++;
		maxInFlight = Math.max(maxInFlight, inFlight);
		await new Promise((r) => setTimeout(r, 20));
		inFlight--;
		fetched.push(id);
		return `FAILED in job ${id}\n##[error]Process completed with exit code 1.`;
	};
	const out = await prGlance({ owner: "acme", repo: "app", number: 42 }, gh);
	assert.deepEqual(fetched.sort(), [101, 102, 103]);
	assert.equal(maxInFlight, 3);
	assert.match(out, /checks: FAILURE · 0 ok, 5 failing, 0 running/);
	assert.match(out, /✗ job5 \(failure\)/);
	assert.match(out, /FAILED in job 103/);
	assert.doesNotMatch(out, /FAILED in job 104/);
	assert.match(out, /logs shown for the first 3 failed jobs; 2 more without logs/);
});

test("prGlance says so when the head commit has no checks yet", async () => {
	const pr = structuredClone(fixture.graphql);
	const node = pr.data.repository.pullRequest;
	node.mergeStateStatus = "BLOCKED";
	node.commits.nodes[0].commit.statusCheckRollup = null;
	const gh: Gh = async (args) => {
		if (args[1] === "graphql") return JSON.stringify(pr);
		throw new Error(`unexpected gh call: ${args.join(" ")}`);
	};
	const out = await prGlance({ owner: "acme", repo: "app", number: 42 }, gh);
	assert.match(out, /checks: none reported on abcdef1 yet\. CI may not have started after the last push, or the repo has no checks; this is not a pass/);
	assert.doesNotMatch(out, /0 ok, 0 failing/);
});
