#!/usr/bin/env node
// iris-lite installer: one command from a Cloudflare account to a claimed
// Telegram bot. Run with `node scripts/install.mjs` (or `--dry-run`) from
// iris-lite/. No dependencies beyond Node, wrangler, and qrcode-terminal
// (see docs/plans/iris-lite-m3.1-plan.md for why that one is reused rather
// than hand-rolled).
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import * as cloudflareReal from "./install/cloudflare.mjs";
import * as wranglerReal from "./install/wrangler.mjs";
import { generateApiToken, generateEncryptionKey } from "./install/keys.mjs";
import * as claimReal from "./install/claim.mjs";

const MODEL_PROVIDERS = new Set(["anthropic", "openai", "workers-ai"]);
const DEFAULT_WORKER_NAME = "iris-lite-dev";
// Cloudflare's own Worker name rule: lowercase letters, digits, dashes, at most 63.
const WORKER_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The value of `--name <worker>` / `--name=<worker>` in `argv`, if given. */
export function workerNameFlag(argv) {
	const index = argv.findIndex((arg) => arg === "--name" || arg.startsWith("--name="));
	if (index === -1) return undefined;
	const value = argv[index].includes("=") ? argv[index].slice("--name=".length) : argv[index + 1];
	if (!value || value.startsWith("-")) throw new Error("missing value for --name");
	return value;
}

/**
 * Wraps each claim step so an error after the deploy names the failed step, says the Worker
 * is already deployed, and what to do next. `claim` is reassigned to the wrapped copy.
 */
export function afterDeploy(claim, url) {
	return Object.fromEntries(
		Object.entries(claim).map(([step, fn]) => [
			step,
			async (...args) => {
				try {
					return await fn(...args);
				} catch (error) {
					// A re-run cannot claim (IRIS_API_TOKEN already exists, so the installer skips the claim), so point at the setup page.
					// Node's fetch failure is just "fetch failed"; the reason (ETIMEDOUT, ECONNREFUSED...) is in error.cause.
					const reason = error.cause?.code ?? error.cause?.message;
					const detail = (reason ? `${error.message} (${reason})` : error.message).replace(/\.$/, "");
					throw new Error(`${step} failed: ${detail}. The Worker is already deployed at ${url} but may not be claimed yet. Open ${url}/setup and paste your IRIS_API_TOKEN to claim the bot.`, { cause: error });
				}
			},
		]),
	);
}

/** Sets the shorter per-address attempt timeout unless the user already configured one via NODE_OPTIONS or a node flag. */
export function setNetworkAttemptTimeout(env = process.env, execArgv = process.execArgv) {
	const flag = "network-family-autoselection-attempt-timeout";
	if (`${env.NODE_OPTIONS ?? ""} ${execArgv.join(" ")}`.includes(flag)) return;
	setDefaultAutoSelectFamilyAttemptTimeout(2000);
}

/**
 * The whole flow, with every external effect injected (`cf`, `wrangler`, `prompt`,
 * `log`) so it can be driven end to end against fakes - see test/install/install.test.ts.
 * `dryRun` skips every mutating call (gateway create, secret bulk, deploy) and just
 * reports what would happen; the one read-only call, `wrangler.listSecrets`, still runs,
 * since knowing whether the keys would be generated is itself useful to print.
 */
export async function runInstall({ prompt, cf, wrangler, claim, log, dryRun = false, workerName: flagName = /** @type {string | undefined} */ (undefined) }) {
	log("iris-lite installer");

	const accountId = await prompt("Cloudflare account id: ");
	const apiToken = await prompt("Cloudflare API token (Workers Scripts Edit, AI Gateway Edit): ");
	const workerName = flagName ?? ((await prompt(`Worker name - team rule iris-lite-<person>-<thing> [${DEFAULT_WORKER_NAME}]: `)).trim() || DEFAULT_WORKER_NAME);
	if (!WORKER_NAME_RE.test(workerName)) throw new Error(`invalid Worker name "${workerName}" - use lowercase letters, digits and dashes, at most 63 characters`);
	// Right after the name is validated, so a refused name wastes no further input. The installer cannot tell its own
	// earlier Worker from somebody else's under the same name, so every existing Worker needs a yes.
	if (await cf.workerExists(accountId, apiToken, workerName)) {
		const answer = await prompt(`A Worker named "${workerName}" already exists on this account. If it is yours this is an upgrade; if it belongs to someone else it will be replaced. Continue? (y/N): `);
		if (!/^y(es)?$/i.test(answer.trim())) throw new Error(`stopped: "${workerName}" already exists - pick another Worker name`);
	}
	const telegramBotToken = (await prompt("Telegram bot token (from @BotFather): ")).trim();
	// On every run, before anything is stored: a typo on a re-run would otherwise replace the working token and silence the bot.
	await claim.checkBotToken(telegramBotToken);

	let modelProvider = await prompt("Model provider (anthropic/openai/workers-ai) [anthropic]: ");
	modelProvider = modelProvider || "anthropic";
	if (!MODEL_PROVIDERS.has(modelProvider)) throw new Error(`unknown model provider "${modelProvider}" - must be anthropic, openai or workers-ai`);

	const modelApiKey = modelProvider === "workers-ai" ? undefined : await prompt(`${modelProvider} API key: `);
	const modelId = (await prompt("Model id (optional - press Enter for the default): ")) || undefined;

	const existingSecrets = await wrangler.listSecrets(accountId, apiToken, workerName);
	// IRIS_API_TOKEN/IRIS_ENCRYPTION_KEY are generated once and never again: regenerating
	// either on a re-run would make every secret already encrypted under the old key
	// unreadable, and would invalidate the bearer token every existing client holds.
	const newApiToken = existingSecrets.has("IRIS_API_TOKEN") ? undefined : generateApiToken();
	const newEncryptionKey = existingSecrets.has("IRIS_ENCRYPTION_KEY") ? undefined : generateEncryptionKey();

	// Printed immediately, not "at the end": Cloudflare secrets are write-only, so once
	// wrangler.bulkSecrets below sets one, there is no way to ever read it back. A real
	// live run found that any later step (gateway creation, the bulk call, deploy, the
	// claim flow - a flaky network, a Telegram API hiccup, a transient Cloudflare error)
	// can still fail, which would otherwise strand a successfully-generated-and-set key
	// with no record of it anywhere. Printing here means a later failure still leaves it
	// in the user's terminal scrollback; a later success changes nothing about this output.
	if (!dryRun) {
		if (newApiToken) log(`IRIS_API_TOKEN (save this - it will not be shown again): ${newApiToken}`);
		if (newEncryptionKey) log(`IRIS_ENCRYPTION_KEY (save this - it will not be shown again): ${newEncryptionKey}`);
	}

	// wrangler secret bulk only touches the keys given here - a key left out (because it
	// already exists, like IRIS_API_TOKEN above, or because it genuinely has no value, like
	// an omitted modelApiKey for workers-ai) keeps whatever is already set for it, untouched.
	const secretsToSet = {
		TELEGRAM_BOT_TOKEN: telegramBotToken,
		IRIS_MODEL_PROVIDER: modelProvider,
		...(modelApiKey ? { IRIS_MODEL_API_KEY: modelApiKey } : {}),
		...(modelId ? { IRIS_MODEL: modelId } : {}),
		...(newApiToken ? { IRIS_API_TOKEN: newApiToken } : {}),
		...(newEncryptionKey ? { IRIS_ENCRYPTION_KEY: newEncryptionKey } : {}),
	};

	if (dryRun) {
		log(`--dry-run: would ${existingSecrets.size ? "update" : "create"} the AI Gateway "iris-lite" (GET first, create only if missing), set ${Object.keys(secretsToSet).length} secret(s) (${Object.keys(secretsToSet).join(", ")}), then wrangler deploy --name ${workerName}.`);
		if (newApiToken) log("--dry-run: would generate a new IRIS_API_TOKEN (none set yet)");
		if (newEncryptionKey) log("--dry-run: would generate a new IRIS_ENCRYPTION_KEY (none set yet)");
		return { dryRun: true, secretsToSet: Object.keys(secretsToSet) };
	}

	const { gateway, created } = await cf.ensureGateway(accountId, apiToken);
	log(created ? `created the AI Gateway "${gateway.id}"` : `the AI Gateway "${gateway.id}" already exists`);

	await wrangler.bulkSecrets(secretsToSet, accountId, apiToken, workerName);
	log(`set ${Object.keys(secretsToSet).length} secret(s)`);

	const { url } = await wrangler.deploy(accountId, apiToken, workerName);
	log(`deployed: ${url}`);
	const rawClaim = claim;
	claim = afterDeploy(claim, url); // fresh-token path: a failure names the step and says to claim at /setup

	// Cloudflare secrets are write-only: if IRIS_API_TOKEN already existed, this script cannot
	// read it back, so on a re-run it asks for it (optional) to run the same claim/status flow.
	// The installer never logs the token (the terminal still shows it while typed, like the other prompts); skipping prints the exact commands to run by hand instead.
	let claimed = false;
	let claimToken = newApiToken;
	if (!claimToken) {
		log("IRIS_API_TOKEN already existed from a previous run - its value cannot be read back.");
		claimToken = (await prompt("Existing IRIS_API_TOKEN (optional - press Enter to skip the claim step): ")).trim() || undefined;
	}
	const printManualCommands = () => {
		log("To claim the bot, or check whether it is claimed, run these with your saved token:");
		log(`  curl -X POST ${url}/telegram/claim -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
		log(`  curl ${url}/setup/status -H "Authorization: Bearer <IRIS_API_TOKEN>"`);
	};
	if (claimToken) {
		// A pasted token handles its own errors below and needs the HTTP status the wrapper would hide, so it uses the raw helpers.
		const steps = newApiToken ? claim : rawClaim;
		try {
			const status = await steps.getSetupStatus(url, claimToken);
			if (status.telegram.owner === "claimed") {
				log("the Telegram bot is already claimed");
				claimed = true;
			} else {
				const { link } = await steps.claimBot(url, claimToken);
				log(`claim link: ${link}`);
				await steps.printClaimQr(link, log);
				await steps.pollUntilClaimed(url, claimToken);
				log("claimed - send a message to the bot on Telegram to try it");
				claimed = true;
			}
		} catch (error) {
			// A pasted token can be stale or mistyped, and the deploy has already succeeded: don't fail the whole run over it.
			if (newApiToken) throw error;
			log(
				error.status === 401 || error.status === 403
					? `the pasted IRIS_API_TOKEN was not accepted (${error.message}) - claim step skipped.`
					: `could not check or claim the bot with the pasted IRIS_API_TOKEN (${error.message}) - claim step skipped.`,
			);
			printManualCommands();
		}
	} else {
		log("claim step skipped.");
		printManualCommands();
	}

	return { gateway, created, secretsSet: Object.keys(secretsToSet), apiToken: newApiToken, encryptionKey: newEncryptionKey, url, claimed };
}

/**
 * A plain line reader over stdin, not `node:readline`: tried `readline`/`readline/promises`
 * first, and confirmed (with a minimal reproduction, not assumed) that a second sequential
 * `question()` call on piped/non-TTY stdin never resolves, even with more input already
 * buffered - a real Node limitation, not something fixable by using the module differently.
 * This never touches TTY-only APIs, so it behaves identically whether input is typed or piped
 * (which `--dry-run` and this script's own tests both rely on), at the cost of not masking a
 * secret's typed characters - the ticket's actual requirement (never print a secret to a log,
 * never write one outside `.dev.vars`) holds either way; this is only about what the terminal
 * echoes back while typing.
 */
export class LineReader {
	#buffer = "";
	#resolvers = [];
	constructor(input = process.stdin, output = process.stdout) {
		this.output = output;
		input.setEncoding("utf8");
		input.on("data", (chunk) => {
			this.#buffer += chunk;
			this.#drain();
		});
		// At EOF nothing more will arrive: answer whatever is still waiting with "" so an unattended re-run does not hang.
		input.on("end", () => {
			this.#ended = true;
			this.#drain();
			for (const resolve of this.#resolvers.splice(0)) resolve("");
		});
	}
	#ended = false;
	#drain() {
		let newline;
		while ((newline = this.#buffer.indexOf("\n")) !== -1 && this.#resolvers.length) {
			const line = this.#buffer.slice(0, newline).replace(/\r$/, "");
			this.#buffer = this.#buffer.slice(newline + 1);
			this.#resolvers.shift()(line);
		}
	}
	question(prompt) {
		this.output.write(prompt);
		return new Promise((resolve) => {
			if (this.#ended && !this.#buffer.includes("\n")) return resolve("");
			this.#resolvers.push(resolve);
			this.#drain();
		});
	}
}

let sharedLineReader;
async function realPrompt(question) {
	sharedLineReader ??= new LineReader();
	return sharedLineReader.question(question);
}

async function main() {
	// Node 22 on WSL2 times out fetching workers.dev while curl works; a shorter per-address attempt timeout fixes it.
	setNetworkAttemptTimeout();
	const dryRun = process.argv.includes("--dry-run");
	const workerName = workerNameFlag(process.argv);
	try {
		await runInstall({
			prompt: realPrompt,
			cf: cloudflareReal,
			wrangler: wranglerReal,
			claim: claimReal,
			log: (message) => console.log(message),
			dryRun,
			workerName,
		});
	} finally {
		// stdin's own "data" listener (LineReader) otherwise keeps the event loop - and the
		// process - alive forever once used.
		process.stdin.pause();
	}
}

// Only runs the real flow when executed directly (`node scripts/install.mjs`), not when
// imported for tests.
if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`install failed: ${error.message}`);
		process.exitCode = 1;
	});
}
