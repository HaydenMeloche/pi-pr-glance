import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type PrRef = { owner: string; repo: string; number: number };

export type Gh = (args: string[], signal?: AbortSignal) => Promise<string>;

export const runGh: Gh = async (args, signal) => {
	const { stdout } = await exec("gh", args, { maxBuffer: 32 * 1024 * 1024, signal, timeout: 60_000 });
	return stdout;
};

const LOG_LINES = 30;
const LOG_CONTEXT = 3;
const MAX_JOB_LOGS = 3;
const COMMENT_CHARS = 300;
const BOTS = /\[bot\]$|^(chatgpt-codex-connector|cursor|github-actions|linear-code|dependabot|renovate)$/;

export function parseRef(input: string, defaultRepo?: { owner: string; repo: string }): PrRef {
	const s = input.trim();
	const url = s.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
	if (url) return { owner: url[1], repo: url[2], number: Number(url[3]) };
	const full = s.match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
	if (full) return { owner: full[1], repo: full[2], number: Number(full[3]) };
	const short = s.match(/^([\w.-]+)?#?(\d+)$/);
	if (short && defaultRepo) {
		return { owner: defaultRepo.owner, repo: short[1] && short[1] !== "#" ? short[1] : defaultRepo.repo, number: Number(short[2]) };
	}
	throw new Error(`Can't read a PR from "${input}". Use a URL, owner/repo#123, or repo#123.`);
}

const QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){
title url state isDraft mergeable mergeStateStatus reviewDecision headRefName baseRefName headRefOid additions deletions changedFiles mergedAt mergedBy{login} mergeCommit{oid}
isInMergeQueue autoMergeRequest{mergeMethod enabledBy{login}}
reviewRequests(first:20){nodes{requestedReviewer{__typename ... on User{login} ... on Team{slug organization{login}} ... on Bot{login}}}}
author{login} labels(first:20){nodes{name}}
reviewThreads(first:100){nodes{id isResolved isOutdated path line originalLine comments(first:20){totalCount nodes{databaseId author{login} body url}}}}
reviews(last:50){nodes{author{login} state body commit{oid}}}
comments(last:50){nodes{author{login} body}}
commits(last:1){nodes{commit{statusCheckRollup{state contexts(first:100){nodes{__typename
... on CheckRun{name status conclusion detailsUrl databaseId title summary}
... on StatusContext{context state targetUrl description}}}}}}}}}}`;

type Check = { name: string; state: string; url?: string; jobId?: number; summary?: string };

function oneLine(s: string, max = COMMENT_CHARS) {
	const t = s
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<details>[\s\S]*?<\/details>/g, "")
		.replace(/<[^>]+>/g, "")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/[*_`#]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function normalizeChecks(nodes: any[]): Check[] {
	return nodes.map((n) =>
		n.__typename === "CheckRun"
			? {
					name: n.name,
					state: n.status === "COMPLETED" ? n.conclusion : n.status,
					url: n.detailsUrl,
					jobId: /\/actions\/runs\/\d+\/job\/\d+/.test(n.detailsUrl ?? "") ? n.databaseId : undefined,
					summary: n.summary,
				}
			: { name: n.context, state: n.state, url: n.targetUrl },
	);
}

async function failedLog(gh: Gh, ref: PrRef, jobId: number, signal?: AbortSignal) {
	try {
		const raw = await gh(["api", `repos/${ref.owner}/${ref.repo}/actions/jobs/${jobId}/logs`, "--allow-escape-sequences"], signal);
		const lines = raw
			.split("\n")
			.map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "").replace(/\x1b\[[0-9;]*m/g, ""))
			.filter((l) => l.trim() && !/^##\[(group|endgroup|start-action|end-action)/.test(l) && !/^Post job cleanup/.test(l));
		const isError = (l: string) => /##\[error\]|\[ERROR\]|\berror\b|\bFAIL(ED|URE)?\b|Traceback|panic:/i.test(l);
		let end = lines.length;
		for (let i = lines.length - 1; i >= 0; i--) {
			if (isError(lines[i])) {
				end = i + 1;
				break;
			}
		}
		const window = Math.max(0, end - LOG_LINES);
		const firstError = lines.slice(window, end).findIndex(isError);
		const start = firstError >= 0 ? Math.max(window, window + firstError - LOG_CONTEXT) : window;
		return lines.slice(start, end).map((l) => `      ${l.slice(0, 240)}`);
	} catch (e: any) {
		return [`      (couldn't fetch the log: ${String(e?.message ?? e).split("\n")[0]})`];
	}
}

async function behindBy(gh: Gh, ref: PrRef, base: string, head: string, signal?: AbortSignal) {
	try {
		const raw = await gh(["api", `repos/${ref.owner}/${ref.repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, "--jq", ".behind_by"], signal);
		const n = Number(raw.trim());
		return Number.isFinite(n) && n > 0 ? `${n} commit${n === 1 ? "" : "s"}` : undefined;
	} catch {
		return undefined;
	}
}

function codexState(comments: any[], head: string) {
	for (const c of [...comments].reverse()) {
		const m = String(c.body ?? "").match(/<!-- codex-review-state:v1 (\{.*?\}) -->/);
		if (!m) continue;
		try {
			const r = JSON.parse(m[1]).code_review ?? {};
			const stale = !r.commit_sha ? "" : r.commit_sha === head ? ", on head" : `, reviewed ${String(r.commit_sha).slice(0, 7)} not head`;
			const findings = r.has_unresolved_findings ? "unresolved findings" : r.has_any_findings ? "findings, all resolved" : "no findings";
			return `${r.status ?? "unknown"}, ${findings}${stale}`;
		} catch {
			return "state comment unreadable";
		}
	}
	return undefined;
}

export async function prGlance(ref: PrRef, gh: Gh = runGh, signal?: AbortSignal): Promise<string> {
	const raw = await gh(
		["api", "graphql", "-f", `query=${QUERY}`, "-F", `owner=${ref.owner}`, "-F", `repo=${ref.repo}`, "-F", `number=${ref.number}`],
		signal,
	);
	const pr = JSON.parse(raw).data?.repository?.pullRequest;
	if (!pr) throw new Error(`${ref.owner}/${ref.repo}#${ref.number} not found`);

	const out: string[] = [];
	const head = pr.headRefOid as string;
	const state = pr.isDraft ? "DRAFT" : pr.state;
	out.push(`${ref.owner}/${ref.repo}#${ref.number}: ${pr.title}`);
	out.push(`${pr.url}`);
	out.push(
		`${state} · ${pr.headRefName} → ${pr.baseRefName} @ ${head.slice(0, 7)} · by ${pr.author?.login ?? "?"} · +${pr.additions} -${pr.deletions} in ${pr.changedFiles} files`,
	);
	const labels = (pr.labels?.nodes ?? []).map((l: any) => l.name);
	const merge =
		pr.state === "MERGED"
			? `merged ${String(pr.mergedAt ?? "").slice(0, 10)} by ${pr.mergedBy?.login ?? "?"} as ${String(pr.mergeCommit?.oid ?? "?").slice(0, 7)}`
			: `merge: ${pr.mergeStateStatus ?? "?"} (${pr.mergeable ?? "?"})`;
	out.push(`${merge} · review: ${pr.reviewDecision ?? "none required"}${labels.length ? ` · labels: ${labels.join(", ")}` : ""}`);
	const extra: string[] = [];
	const requested = (pr.reviewRequests?.nodes ?? [])
		.map((n: any) => n.requestedReviewer)
		.filter(Boolean)
		.map((r: any) => (r.__typename === "Team" ? `${r.organization?.login}/${r.slug}` : r.login));
	if (pr.state === "OPEN" && requested.length) extra.push(`waiting on: ${requested.join(", ")}`);
	if (pr.isInMergeQueue) extra.push("in the merge queue");
	if (pr.autoMergeRequest) extra.push(`auto-merge on (${String(pr.autoMergeRequest.mergeMethod).toLowerCase()}, by ${pr.autoMergeRequest.enabledBy?.login ?? "?"})`);
	if (pr.state === "OPEN" && pr.mergeStateStatus === "BEHIND") {
		const behind = await behindBy(gh, ref, pr.baseRefName, pr.headRefName, signal);
		extra.push(behind ? `${behind} behind ${pr.baseRefName}` : `behind ${pr.baseRefName}`);
	}
	if (extra.length) out.push(extra.join(" · "));

	const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
	const checks = normalizeChecks(rollup?.contexts?.nodes ?? []);
	const bad = checks.filter((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(c.state));
	const running = checks.filter((c) => ["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED", "EXPECTED"].includes(c.state));
	const passed = checks.length - bad.length - running.length;
	out.push("");
	if (checks.length === 0 && pr.state === "OPEN") {
		out.push(`checks: none reported on ${head.slice(0, 7)} yet. CI may not have started after the last push, or the repo has no checks; this is not a pass`);
	} else {
		out.push(`checks: ${rollup?.state ?? "none"} · ${passed} ok, ${bad.length} failing, ${running.length} running`);
	}
	for (const c of running) out.push(`  … ${c.name} (${c.state.toLowerCase()})`);
	const withLogs = bad.filter((c) => c.jobId).slice(0, MAX_JOB_LOGS);
	const logs = new Map(await Promise.all(withLogs.map(async (c) => [c, await failedLog(gh, ref, c.jobId!, signal)] as const)));
	for (const c of bad) {
		out.push(`  ✗ ${c.name} (${c.state.toLowerCase()})${c.url ? ` ${c.url}` : ""}`);
		out.push(...(logs.get(c) ?? []));
	}
	const skipped = bad.filter((c) => c.jobId).length - withLogs.length;
	if (skipped > 0) out.push(`  (logs shown for the first ${MAX_JOB_LOGS} failed jobs; ${skipped} more without logs)`);

	const threads = (pr.reviewThreads?.nodes ?? []).filter((t: any) => !t.isResolved);
	out.push("");
	out.push(`unresolved threads: ${threads.length}`);
	for (const t of threads) {
		const first = t.comments.nodes[0];
		const replies = t.comments.totalCount - 1;
		const where = `${t.path}:${t.line ?? t.originalLine ?? "?"}${t.isOutdated ? " (outdated)" : ""}`;
		out.push(`  - ${where} · ${first?.author?.login ?? "?"}${replies ? ` (+${replies} replies)` : ""}: ${oneLine(first?.body ?? "")}`);
		out.push(`    ${first?.url ?? ""}${first?.url ? " · " : ""}thread ${t.id}${first?.databaseId ? ` · comment ${first.databaseId}` : ""}`);
	}

	const reviews = pr.reviews?.nodes ?? [];
	const comments = pr.comments?.nodes ?? [];
	const humanReviews = new Map<string, any>();
	for (const r of reviews) {
		const who = r.author?.login ?? "?";
		if (BOTS.test(who)) continue;
		if (r.state === "COMMENTED" && !r.body?.trim()) continue;
		humanReviews.set(who, r);
	}
	if (humanReviews.size) {
		out.push("");
		out.push("reviews:");
		for (const [who, r] of humanReviews) {
			const stale = r.commit?.oid && r.commit.oid !== head ? ` on ${r.commit.oid.slice(0, 7)}` : "";
			out.push(`  - ${who}: ${r.state.toLowerCase()}${stale}${r.body?.trim() ? `: ${oneLine(r.body, 200)}` : ""}`);
		}
	}

	const humanComments = comments.filter((c: any) => !BOTS.test(c.author?.login ?? "") && c.body?.trim()).slice(-5);
	if (humanComments.length) {
		out.push("");
		out.push(`recent comments (last ${humanComments.length}):`);
		for (const c of humanComments) out.push(`  - ${c.author?.login ?? "?"}: ${oneLine(c.body, 200)}`);
	}

	const bots: string[] = [];
	const codex = codexState(comments, head);
	if (codex) bots.push(`  codex: ${codex}`);
	const bugbot = checks.find((c) => c.name === "Cursor Bugbot");
	if (bugbot) {
		const found = reviews
			.filter((r: any) => r.author?.login === "cursor" && /BUGBOT_REVIEW/.test(r.body ?? ""))
			.map((r: any) => String(r.body).match(/found (\d+) potential issues?/)?.[1])
			.filter(Boolean)
			.pop();
		const verdict = bugbot.state === "NEUTRAL" ? `left comments${found ? ` (${found} issues)` : ""}` : bugbot.state.toLowerCase();
		bots.push(`  bugbot: ${verdict}`);
	}
	if (bots.length) {
		out.push("");
		out.push("bots:");
		out.push(...bots);
	}

	return out.join("\n");
}
