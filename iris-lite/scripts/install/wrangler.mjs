import { spawn } from "node:child_process";

/**
 * The public shape every exported function below calls `runner` with - deliberately not the
 * same type as `realRunner`'s own signature, which also takes `spawnImpl` (test-only plumbing
 * for `realRunner` itself, not part of what a caller-supplied runner needs to accept).
 * @typedef {(args: string[], options?: { stdin?: string, env?: Record<string, string> }) => Promise<{ code: number, stdout: string, stderr: string }>} Runner
 */

/** `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID`, merged over the parent's own env - what every `wrangler`-backed call authenticates with. */
function cloudflareEnv(accountId, apiToken) {
	return { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: apiToken };
}

/**
 * Runs `wrangler <args>`, optionally piping `stdin` to it, and resolves with its
 * stdout/stderr/exit code - never rejects on a non-zero exit, so callers can
 * decide what a given command's failure means. The real runner every exported
 * function below defaults to; tests inject a fake one instead.
 *
 * `env` is merged over `process.env`, not replacing it - `spawn` otherwise inherits
 * only the parent's own environment, which does not contain the Cloudflare account
 * id/token the user just typed into a prompt. Without this, every wrangler-backed
 * call silently authenticates as whatever (if anything) already happened to be in
 * the ambient shell - exactly the bug this merge is fixing, caught against a real
 * account, not by the fakes-based tests, which never exercised env passing at all.
 * @param {string[]} args
 * @param {{ stdin?: string, env?: Record<string, string>, spawnImpl?: typeof spawn }} [options]
 */
export function realRunner(args, { stdin, env, spawnImpl = spawn } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawnImpl("npx", ["wrangler", ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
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

/**
 * `wrangler secret list`'s own exact wording for a Worker that hasn't been deployed yet (confirmed
 * against wrangler's source - the one case its "secret list" command doesn't fall back to treating
 * as empty, unlike "secret bulk", which auto-creates a draft Worker on this same underlying error).
 * No structured code/JSON shape survives into the CLI's stderr for this - wrangler's own handler
 * catches the API's `isWorkerNotFoundError` (API error code 10007/10090) and re-throws it as this
 * fixed, un-coded message, so string-matching on it is the only signal available to us. Matching
 * both the "not found" line and its "run wrangler deploy first" companion line (always emitted
 * together, from the same error) keeps this from mistaking some other, unrelated error for this one.
 */
const WORKER_NOT_FOUND_RE = /Worker "[^"]+"[^\n]* not found\.[\s\S]*If this is a new Worker, run `wrangler deploy` first to create it\./;

/**
 * Secret names already set on the Worker (never their values - wrangler never returns those).
 * A Worker that hasn't been deployed yet - the state of every first-time install, before its
 * first `deploy()` - trivially has no secrets, rather than being an error.
 * @param {Runner} [runner]
 */
export async function listSecrets(accountId, apiToken, workerName, runner = realRunner) {
	const result = await runner(["secret", "list", "--name", workerName], { env: cloudflareEnv(accountId, apiToken) });
	if (result.code !== 0) {
		if (WORKER_NOT_FOUND_RE.test(result.stderr)) return new Set();
		throw new Error(`wrangler secret list failed: ${result.stderr || result.stdout}`);
	}
	const parsed = JSON.parse(result.stdout);
	return new Set(parsed.map((secret) => secret.name));
}

/**
 * Sets every key in `secrets` in one call. Piped over stdin, so a secret value never touches disk or a command-line argument.
 * @param {Runner} [runner]
 */
export async function bulkSecrets(secrets, accountId, apiToken, workerName, runner = realRunner) {
	const result = await runner(["secret", "bulk", "--name", workerName], { stdin: JSON.stringify(secrets), env: cloudflareEnv(accountId, apiToken) });
	if (result.code !== 0) throw new Error(`wrangler secret bulk failed: ${result.stderr || result.stdout}`);
}

/**
 * Deploys the Worker under `workerName` (overriding the name in wrangler.jsonc) - creates the Durable Objects and runs their migrations on first deploy. Returns the deployed `*.workers.dev` URL, parsed from wrangler's own output.
 * @param {Runner} [runner]
 */
export async function deploy(accountId, apiToken, workerName, runner = realRunner) {
	const result = await runner(["deploy", "--name", workerName], { env: cloudflareEnv(accountId, apiToken) });
	if (result.code !== 0) throw new Error(`wrangler deploy failed: ${result.stderr || result.stdout}`);
	const match = result.stdout.match(/https:\/\/\S+\.workers\.dev/);
	if (!match) throw new Error(`could not find the deployed Worker's URL in wrangler's output:\n${result.stdout}`);
	return { stdout: result.stdout, url: match[0] };
}
