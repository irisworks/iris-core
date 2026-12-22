#!/usr/bin/env node
// iris-lite installer: one command from a Cloudflare account to a claimed
// Telegram bot. Run with `node scripts/install.mjs` (or `--dry-run`) from
// iris-lite/. No dependencies beyond Node, wrangler, and qrcode-terminal
// (see docs/plans/iris-lite-m3.1-plan.md for why that one is reused rather
// than hand-rolled).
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

	// Cloudflare secrets are write-only: if IRIS_API_TOKEN already existed, this script
	// has no way to read its value back, so it cannot authenticate to call its own
	// POST /telegram/claim or GET /setup/status. Only attempt the claim/status flow when
	// a fresh token was just generated - the common case (a first run), and the only
	// one where the token is actually known here.
	let claimed = false;
	if (newApiToken) {
		const status = await claim.getSetupStatus(url, newApiToken);
		if (status.telegram.owner === "claimed") {
			log("the Telegram bot is already claimed");
			claimed = true;
		} else {
			const { link } = await claim.claimBot(url, newApiToken);
			log(`claim link: ${link}`);
			await claim.printClaimQr(link, log);
			await claim.pollUntilClaimed(url, newApiToken);
			log("claimed - send a message to the bot on Telegram to try it");
			claimed = true;
		}
	} else {
		log("IRIS_API_TOKEN already existed from a previous run - cannot read its value back to check claim status. If the bot isn't answering, check GET /setup/status yourself with your saved token.");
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
	}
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
