#!/usr/bin/env node
// Benchmarks the same PR questions with and without pr_glance against the fake
// gh in bench/bin, so every run sees identical data and no network.
//
//   node bench/run.mjs --model claude-code/claude-sonnet-5-5 --reps 3 [--provider-ext <path>] [--only 101,102]
//
// Each run is a fresh `pi -p` with discovery off (no extensions, skills,
// context files or prompt templates). The only difference between the arms is
// `-e src/index.ts`. Results go to bench/results/<timestamp>/.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const args = Object.fromEntries(
	process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") ? true : (all[i + 1] ?? true)]] : acc), []),
);
const model = args.model ?? "claude-code/claude-sonnet-5-5";
const reps = Number(args.reps ?? 3);
const providerExt = args["provider-ext"];
const scenarios = JSON.parse(readFileSync(join(here, "scenarios.json"), "utf8"));
const only = args.only ? String(args.only).split(",").map(Number) : undefined;
const prs = scenarios.prs.filter((p) => !only || only.includes(p.number));

const QUESTION = (n) =>
	`Check on PR ${scenarios.repo}#${n}: is it ready to merge, and if not, what exactly is blocking it (failing CI with the cause, unresolved review comments, bot findings)? Answer in under 120 words.`;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = join(here, "results", stamp);
mkdirSync(out, { recursive: true });

// Interleave arms and shuffle with a fixed seed, so neither arm always runs first.
let seed = Number(args.seed ?? 1);
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const plan = [];
for (let rep = 1; rep <= reps; rep++) for (const pr of prs) for (const arm of ["without", "with"]) plan.push({ rep, pr: pr.number, arm });
for (let i = plan.length - 1; i > 0; i--) {
	const j = Math.floor(rand() * (i + 1));
	[plan[i], plan[j]] = [plan[j], plan[i]];
}

function runOne({ rep, pr, arm }) {
	const tag = `${arm}-${pr}-${rep}`;
	const sessionDir = join(out, "sessions", tag);
	mkdirSync(sessionDir, { recursive: true });
	const piArgs = ["-p", "--session-dir", sessionDir, "--model", model, "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--offline"];
	if (providerExt) piArgs.push("-e", providerExt);
	if (arm === "with") piArgs.push("-e", join(root, "src/index.ts"));
	piArgs.push(QUESTION(pr));
	const env = { ...process.env, PATH: `${join(here, "bin")}:${process.env.PATH}`, FAKE_GH_LOG: join(out, "gh", `${tag}.jsonl`), GH_TOKEN: "fake", GH_PROMPT_DISABLED: "1" };
	mkdirSync(join(out, "gh"), { recursive: true });
	return new Promise((done) => {
		const started = Date.now();
		const child = spawn("pi", piArgs, { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", () => {});
		const timer = setTimeout(() => child.kill("SIGTERM"), 300_000);
		child.on("close", (code) => {
			clearTimeout(timer);
			writeFileSync(join(out, "answers", `${tag}.md`), stdout);
			done({ tag, code, wallMs: Date.now() - started });
		});
	});
}

mkdirSync(join(out, "answers"), { recursive: true });
writeFileSync(join(out, "plan.json"), JSON.stringify({ model, reps, providerExt: providerExt ?? null, seed: Number(args.seed ?? 1), plan }, null, 2));
console.log(`${plan.length} runs → ${out}`);
const runs = [];
for (const [i, item] of plan.entries()) {
	const r = await runOne(item);
	runs.push({ ...item, ...r });
	console.log(`[${i + 1}/${plan.length}] ${r.tag} exit=${r.code} ${(r.wallMs / 1000).toFixed(1)}s`);
}
writeFileSync(join(out, "runs.json"), JSON.stringify(runs, null, 2));
console.log(`done → node bench/report.mjs ${out}`);
