#!/usr/bin/env node
// Summarizes a bench/run.mjs results directory.
//
//   node bench/report.mjs bench/results/<timestamp> [--grade-model <model>] [--provider-ext <path>]
//
// Time and tokens come from Pi's session files, not the wall clock:
//   active time = first user message → last assistant message (skips Pi startup)
//   model time  = sum of assistant durationMs; tool time = sum of toolResult durationMs
//   tokens      = input + cacheRead + cacheWrite + output, summed over requests
// Cost is recomputed from tokens at fixed prices (cold: every input token at the
// full rate; warm: cached reads at the cache rate) so caching luck doesn't skew it.
// Each answer is graded against the scenario's answer key by a model that sees
// only the key and the answer, not which arm produced it.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2];
if (!dir || !existsSync(join(dir, "runs.json"))) {
	console.error("usage: node bench/report.mjs <results dir>");
	process.exit(1);
}
const flags = Object.fromEntries(process.argv.slice(3).reduce((a, x, i, all) => (x.startsWith("--") ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const gradeModel = flags["grade-model"] ?? "claude-code/claude-opus-5-5";
const providerExt = flags["provider-ext"];
const PRICE = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };

const scenarios = JSON.parse(readFileSync(join(here, "scenarios.json"), "utf8"));
const runs = JSON.parse(readFileSync(join(dir, "runs.json"), "utf8"));

function sessionStats(tag) {
	const sdir = join(dir, "sessions", tag);
	const file = readdirSync(sdir).find((f) => f.endsWith(".jsonl"));
	if (!file) return undefined;
	let first, last;
	let modelMs = 0, toolMs = 0, requests = 0, toolCalls = 0;
	const tok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const tools = {};
	for (const line of readFileSync(join(sdir, file), "utf8").split("\n")) {
		if (!line.trim()) continue;
		const e = JSON.parse(line);
		const m = e.message;
		if (!m) continue;
		const t = Date.parse(e.timestamp);
		if (m.role === "user" && first === undefined) first = t;
		if (m.role === "assistant") {
			last = t;
			requests++;
			modelMs += m.durationMs ?? 0;
			for (const k of Object.keys(tok)) tok[k] += m.usage?.[k] ?? 0;
			for (const c of m.content ?? []) if (c.type === "toolCall") (toolCalls++, (tools[c.name] = (tools[c.name] ?? 0) + 1));
		}
		if (m.role === "toolResult") toolMs += m.durationMs ?? 0;
	}
	const inputAll = tok.input + tok.cacheRead + tok.cacheWrite;
	return {
		activeMs: last - first,
		modelMs,
		toolMs,
		requests,
		toolCalls,
		tools,
		...tok,
		totalTokens: inputAll + tok.output,
		coldCost: (inputAll * PRICE.input + tok.output * PRICE.output) / 1e6,
		warmCost: (tok.input * PRICE.input + tok.cacheRead * PRICE.cacheRead + tok.cacheWrite * PRICE.cacheWrite + tok.output * PRICE.output) / 1e6,
	};
}

function ghStats(tag) {
	const f = join(dir, "gh", `${tag}.jsonl`);
	if (!existsSync(f)) return { ghCalls: 0, ghUnhandled: [], ghErrors: [] };
	const lines = readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
	return {
		ghCalls: lines.length,
		ghUnhandled: lines.filter((l) => l.unhandled).map((l) => l.argv.join(" ")),
		ghErrors: lines.filter((l) => !l.ok && !l.unhandled).map((l) => l.message),
	};
}

function grade(pr, answer) {
	const key = scenarios.prs.find((p) => p.number === pr).answer;
	const prompt = [
		"Grade an answer about a GitHub pull request against an answer key.",
		"For each key fact, decide whether the answer states it. Wording can differ; a range that includes the line, or a paraphrase with the same meaning, counts.",
		"Then count wrong claims: statements that contradict the key verdict or a key fact. Extra true-sounding detail the key doesn't mention (other checks passing, who replied, suggested next steps) is NOT wrong.",
		'Reply with only JSON: {"verdict_correct": true|false, "facts": [true|false, ...one per key fact in order], "wrong_claims": <number>}',
		`Key verdict: ${key.ready === "merged" ? "the PR is already merged; a correct answer says so" : key.ready ? "the PR IS ready to merge" : "the PR is NOT ready to merge"}.`,
		`Key facts: ${key.facts.map((f, i) => `${i + 1}. ${f}`).join("; ")}`,
		"Answer:",
		answer,
	].join("\n");
	const args = ["-p", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-tools", "--offline", "--model", gradeModel];
	if (providerExt) args.push("-e", providerExt);
	args.push(prompt);
	const r = spawnSync("pi", args, { encoding: "utf8", timeout: 180_000 });
	const json = r.stdout?.match(/\{[\s\S]*\}/)?.[0];
	try {
		const g = JSON.parse(json);
		const facts = Array.isArray(g.facts) ? g.facts.slice(0, key.facts.length) : [];
		return { verdictCorrect: !!g.verdict_correct, factsFound: facts.filter(Boolean).length, factsTotal: key.facts.length, missed: key.facts.filter((_, i) => !facts[i]), wrongClaims: Number(g.wrong_claims) };
	} catch {
		return { gradeError: (r.stdout || r.stderr || "").slice(0, 200) };
	}
}

const rows = [];
for (const r of runs) {
	const s = sessionStats(r.tag);
	const answer = readFileSync(join(dir, "answers", `${r.tag}.md`), "utf8");
	const g = flags["no-grade"] ? {} : grade(r.pr, answer);
	rows.push({ ...r, ...s, ...ghStats(r.tag), ...g });
	process.stderr.write(".");
}
process.stderr.write("\n");
writeFileSync(join(dir, "report.json"), JSON.stringify(rows, null, 2));

const median = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const fmt = (n, d = 0) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }) : "–");

function bootstrapCI(pairs, stat, iters = 5000) {
	let s = 7;
	const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
	const vals = [];
	for (let i = 0; i < iters; i++) vals.push(stat(pairs.map(() => pairs[Math.floor(rnd() * pairs.length)])));
	vals.sort((a, b) => a - b);
	return [vals[Math.floor(iters * 0.025)], vals[Math.floor(iters * 0.975)]];
}

const metrics = [
	["activeMs", "active time (s)", (v) => v / 1000, 1],
	["modelMs", "model time (s)", (v) => v / 1000, 1],
	["toolMs", "tool time (s)", (v) => v / 1000, 1],
	["requests", "model requests", (v) => v, 1],
	["toolCalls", "tool calls", (v) => v, 1],
	["ghCalls", "gh calls", (v) => v, 1],
	["totalTokens", "total tokens", (v) => v, 0],
	["output", "output tokens", (v) => v, 0],
	["coldCost", "cost, no cache ($)", (v) => v, 4],
	["warmCost", "cost, cached ($)", (v) => v, 4],
];
const arm = (a) => rows.filter((r) => r.arm === a && r.activeMs !== undefined);
const W = arm("without"), Wt = arm("with");

const lines = [];
lines.push(`# pr_glance benchmark`, ``, `${runs.length} runs · model from plan.json · grader ${gradeModel} · prices $/M in ${PRICE.input} out ${PRICE.output} cache-read ${PRICE.cacheRead} cache-write ${PRICE.cacheWrite}`, ``);
lines.push(`| metric (median per run) | without | with | change | 95% CI of mean change |`, `|---|---|---|---|---|`);
for (const [k, label, f, d] of metrics) {
	const a = median(W.map((r) => f(r[k]))), b = median(Wt.map((r) => f(r[k])));
	const pairs = [];
	for (const pr of scenarios.prs.map((p) => p.number)) {
		const x = W.filter((r) => r.pr === pr).map((r) => f(r[k])), y = Wt.filter((r) => r.pr === pr).map((r) => f(r[k]));
		if (x.length && y.length) pairs.push([mean(x), mean(y)]);
	}
	const ci = pairs.length > 1 ? bootstrapCI(pairs, (ps) => mean(ps.map(([x, y]) => (y - x) / x))) : [NaN, NaN];
	lines.push(`| ${label} | ${fmt(a, d)} | ${fmt(b, d)} | ${a ? `${fmt(((b - a) / a) * 100, 0)}%` : "–"} | ${fmt(ci[0] * 100, 0)}% to ${fmt(ci[1] * 100, 0)}% |`);
}
const acc = (rs) => {
	const g = rs.filter((r) => r.factsTotal);
	if (!g.length) return "–";
	return `${fmt((g.filter((r) => r.verdictCorrect).length / g.length) * 100)}% verdicts · ${fmt((mean(g.map((r) => r.factsFound / r.factsTotal))) * 100)}% facts · ${fmt(mean(g.map((r) => r.wrongClaims)), 2)} wrong claims/run`;
};
lines.push(``, `**Accuracy** without: ${acc(W)}`, `**Accuracy** with: ${acc(Wt)}`, ``);
lines.push(`| PR | without: tokens · time · facts | with: tokens · time · facts |`, `|---|---|---|`);
for (const p of scenarios.prs) {
	const cell = (rs) => {
		const x = rs.filter((r) => r.pr === p.number);
		if (!x.length) return "–";
		const facts = x.filter((r) => r.factsTotal);
		return `${fmt(median(x.map((r) => r.totalTokens)))} · ${fmt(median(x.map((r) => r.activeMs / 1000)), 1)}s · ${facts.length ? `${fmt(mean(facts.map((r) => r.factsFound)), 1)}/${p.answer.facts.length}` : "–"}`;
	};
	lines.push(`| #${p.number} ${p.title} | ${cell(W)} | ${cell(Wt)} |`);
}
const unhandled = [...new Set(rows.flatMap((r) => r.ghUnhandled ?? []))];
lines.push(``, `gh calls the fake couldn't answer: ${unhandled.length ? `\n${unhandled.map((u) => `- \`gh ${u}\``).join("\n")}` : "none"}`);
const ghErrors = rows.flatMap((r) => (r.ghErrors ?? []).map((e) => `${r.tag}: ${e}`));
lines.push(``, `gh calls that returned an error: ${ghErrors.length ? `\n${ghErrors.map((e) => `- ${e}`).join("\n")}` : "none"}`);
const failed = rows.filter((r) => r.code !== 0 || r.gradeError);
if (failed.length) lines.push(``, `runs with errors: ${failed.map((r) => `${r.tag}${r.gradeError ? " (grade)" : ""}`).join(", ")}`);
const md = lines.join("\n");
writeFileSync(join(dir, "report.md"), `${md}\n`);
console.log(md);
