#!/usr/bin/env node
// iris-lite installer: one command from a Cloudflare account to a claimed
// Telegram bot. Run with `node scripts/install.mjs` (or `--dry-run`) from
// iris-lite/. No dependencies beyond Node, wrangler, and qrcode-terminal
// (see docs/plans/iris-lite-m3.1-plan.md for why that one is reused rather
// than hand-rolled).
import { createInterface } from "node:readline/promises";
import * as cloudflareReal from "./install/cloudflare.mjs";
import * as wranglerReal from "./install/wrangler.mjs";
import { generateApiToken, generateEncryptionKey } from "./install/keys.mjs";

const MODEL_PROVIDERS = new Set(["anthropic", "openai", "workers-ai"]);

/**
 * The whole flow, with every external effect injected (`cf`, `wrangler`, `prompt`,
 * `log`) so it can be driven end to end against fakes - see test/install/install.test.ts.
 * `dryRun` skips every mutating call (gateway create, secret bulk, deploy) and just
 * reports what would happen; the one read-only call, `wrangler.listSecrets`, still runs,
 * since knowing whether the keys would be generated is itself useful to print.
 */
export async function runInstall({ prompt, cf, wrangler, log, dryRun = false }) {
	log("iris-lite installer");

	const accountId = await prompt("Cloudflare account id: ");
	const apiToken = await prompt("Cloudflare API token (Workers Scripts Edit, AI Gateway Edit): ", { secret: true });
	const telegramBotToken = await prompt("Telegram bot token (from @BotFather): ", { secret: true });

	let modelProvider = await prompt("Model provider (anthropic/openai/workers-ai) [anthropic]: ");
	modelProvider = modelProvider || "anthropic";
	if (!MODEL_PROVIDERS.has(modelProvider)) throw new Error(`unknown model provider "${modelProvider}" - must be anthropic, openai or workers-ai`);

	const modelApiKey = modelProvider === "workers-ai" ? undefined : await prompt(`${modelProvider} API key: `, { secret: true });
	const modelId = (await prompt("Model id (optional - press Enter for the default): ")) || undefined;

	const existingSecrets = await wrangler.listSecrets();
	// IRIS_API_TOKEN/IRIS_ENCRYPTION_KEY are generated once and never again: regenerating
	// either on a re-run would make every secret already encrypted under the old key
	// unreadable, and would invalidate the bearer token every existing client holds.
	const newApiToken = existingSecrets.has("IRIS_API_TOKEN") ? undefined : generateApiToken();
	const newEncryptionKey = existingSecrets.has("IRIS_ENCRYPTION_KEY") ? undefined : generateEncryptionKey();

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
		log(`--dry-run: would ${existingSecrets.size ? "update" : "create"} the AI Gateway "iris-lite" (GET first, create only if missing), set ${Object.keys(secretsToSet).length} secret(s) (${Object.keys(secretsToSet).join(", ")}), then wrangler deploy.`);
		if (newApiToken) log("--dry-run: would generate a new IRIS_API_TOKEN (none set yet)");
		if (newEncryptionKey) log("--dry-run: would generate a new IRIS_ENCRYPTION_KEY (none set yet)");
		return { dryRun: true, secretsToSet: Object.keys(secretsToSet) };
	}

	const { gateway, created } = await cf.ensureGateway(accountId, apiToken);
	log(created ? `created the AI Gateway "${gateway.id}"` : `the AI Gateway "${gateway.id}" already exists`);

	await wrangler.bulkSecrets(secretsToSet);
	log(`set ${Object.keys(secretsToSet).length} secret(s)`);

	await wrangler.deploy();
	log("deployed");

	// Claiming the bot (POST /telegram/claim, the QR code, polling GET /setup/status) is
	// phase 4 - not wired in yet.

	if (newApiToken) log(`IRIS_API_TOKEN (save this - it will not be shown again): ${newApiToken}`);
	if (newEncryptionKey) log(`IRIS_ENCRYPTION_KEY (save this - it will not be shown again): ${newEncryptionKey}`);

	return { gateway, created, secretsSet: Object.keys(secretsToSet), apiToken: newApiToken, encryptionKey: newEncryptionKey };
}

async function realPrompt(question, { secret = false } = {}) {
	if (!secret) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		try {
			return await rl.question(question);
		} finally {
			rl.close();
		}
	}
	// No readline support for masked input, and no dependency for it (the ticket's own
	// "no dependencies beyond Node and wrangler" rule) - a small raw-mode reader that
	// echoes "*" instead of the typed character.
	return new Promise((resolve, reject) => {
		process.stdout.write(question);
		const stdin = process.stdin;
		const wasRaw = stdin.isRaw;
		stdin.setRawMode(true);
		stdin.resume();
		stdin.setEncoding("utf8");
		let value = "";
		const onData = (char) => {
			if (char === "\u0003") {
				cleanup();
				reject(new Error("aborted"));
				return;
			}
			if (char === "\r" || char === "\n") {
				cleanup();
				process.stdout.write("\n");
				resolve(value);
				return;
			}
			if (char === "\u007f" || char === "\b") {
				if (value.length > 0) {
					value = value.slice(0, -1);
					process.stdout.write("\b \b");
				}
				return;
			}
			value += char;
			process.stdout.write("*");
		};
		const cleanup = () => {
			stdin.removeListener("data", onData);
			stdin.setRawMode(wasRaw ?? false);
			stdin.pause();
		};
		stdin.on("data", onData);
	});
}

async function main() {
	const dryRun = process.argv.includes("--dry-run");
	await runInstall({
		prompt: realPrompt,
		cf: cloudflareReal,
		wrangler: wranglerReal,
		log: (message) => console.log(message),
		dryRun,
	});
}

// Only runs the real flow when executed directly (`node scripts/install.mjs`), not when
// imported for tests.
if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((error) => {
		console.error(`install failed: ${error.message}`);
		process.exitCode = 1;
	});
}
