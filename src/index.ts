import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseRef, prGlance, runGh } from "./pr.ts";

async function repoFromCwd(cwd: string, signal?: AbortSignal) {
	try {
		const { execFile } = await import("node:child_process");
		const url = await new Promise<string>((resolve, reject) =>
			execFile("git", ["-C", cwd, "remote", "get-url", "origin"], { signal }, (err, out) => (err ? reject(err) : resolve(out))),
		);
		const m = url.trim().match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/);
		return m ? { owner: m[1], repo: m[2] } : undefined;
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "pr_glance",
		label: "PR glance",
		description:
			"Summarize a GitHub pull request in one call: state, merge readiness, review decision, failing checks with the tail of each failed job log, unresolved review threads with file:line, human reviews and comments, and Codex/Cursor Bugbot status. Read-only; uses the gh CLI's login.",
		promptSnippet: "Summarize a GitHub PR: checks with failed logs, unresolved threads, reviews, bot status",
		promptGuidelines: [
			"Use pr_glance instead of chaining gh pr view, gh pr checks, gh run view and gh api calls when checking a PR's state, CI failures or review feedback.",
			"Don't call pr_glance repeatedly to wait for CI after a push. Wait for the checks to finish first, with a background watcher if one is available or `gh pr checks <pr> --watch --fail-fast` (exits on the first failure or when all pass), then call pr_glance once for the result.",
		],
		parameters: Type.Object({
			pr: Type.String({ description: "PR URL, owner/repo#123, or repo#123 / 123 (repo taken from the current directory's git remote)" }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const ref = parseRef(params.pr, await repoFromCwd(ctx.cwd, signal));
			const text = await prGlance(ref, runGh, signal);
			return { content: [{ type: "text", text }], details: { ref } };
		},
	});
}
