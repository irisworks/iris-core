import { spawn } from "node:child_process";

/**
 * Runs `wrangler <args>`, optionally piping `stdin` to it, and resolves with its
 * stdout/stderr/exit code - never rejects on a non-zero exit, so callers can
 * decide what a given command's failure means. The real runner every exported
 * function below defaults to; tests inject a fake one instead.
 */
export function realRunner(args, { stdin } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn("npx", ["wrangler", ...args], { stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
		if (stdin !== undefined) child.stdin.end(stdin);
		else child.stdin.end();
	});
}

/** Secret names already set on the Worker (never their values - wrangler never returns those). */
export async function listSecrets(runner = realRunner) {
	const result = await runner(["secret", "list"]);
	if (result.code !== 0) throw new Error(`wrangler secret list failed: ${result.stderr || result.stdout}`);
	const parsed = JSON.parse(result.stdout);
	return new Set(parsed.map((secret) => secret.name));
}

/** Sets every key in `secrets` in one call. Piped over stdin, so a secret value never touches disk or a command-line argument. */
export async function bulkSecrets(secrets, runner = realRunner) {
	const result = await runner(["secret", "bulk"], { stdin: JSON.stringify(secrets) });
	if (result.code !== 0) throw new Error(`wrangler secret bulk failed: ${result.stderr || result.stdout}`);
}

/** Deploys the Worker - creates the Durable Objects and runs their migrations on first deploy. Returns the deployed `*.workers.dev` URL, parsed from wrangler's own output. */
export async function deploy(runner = realRunner) {
	const result = await runner(["deploy"]);
	if (result.code !== 0) throw new Error(`wrangler deploy failed: ${result.stderr || result.stdout}`);
	const match = result.stdout.match(/https:\/\/\S+\.workers\.dev/);
	if (!match) throw new Error(`could not find the deployed Worker's URL in wrangler's output:\n${result.stdout}`);
	return { stdout: result.stdout, url: match[0] };
}
