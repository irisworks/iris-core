#!/usr/bin/env node

import { existsSync, mkdirSync, readdirSync, renameSync } from "fs";
import { join, resolve } from "path";
import qrcodeTerminal from "qrcode-terminal";
import { startApiServer, type SessionInjector } from "./engine/api.js";
import { startBridgeServer } from "./engine/bridge.js";
import { downloadChannel } from "./transports/slack/download.js";
import { createEngine } from "./engine/index.js";
import { createEventsWatcher } from "./engine/events.js";
import { loadLangfuseHook } from "./engine/langfuse.js";
import * as log from "./engine/log.js";
import { shutdownMcp } from "./engine/mcp/index.js";
import { parseSandboxArg, type SandboxConfig, validateSandbox } from "./engine/sandbox.js";
import { getSecretMeta, getSecretProvider } from "./engine/secrets.js";
import { loadExtraSensitiveEnvVars, scrubProcessEnv } from "./engine/secret-store.js";
import { type IrisHandler, SlackBot as SlackBotClass, slackPromptProfile } from "./transports/slack/slack.js";
import { TelegramBot, type IrisTelegramHandler } from "./transports/telegram/telegram.js";
import { ChannelStore } from "./engine/store.js";
import { BridgeTransport } from "./transports/bridge/bridge-transport.js";
import { WebTransport } from "./transports/web/web.js";
import type { ChannelTransport, TransportEvent } from "./transport/types.js";

// ============================================================================
// Config
// ============================================================================

// Transport tokens resolve through the secrets provider so store/proxy-mode
// installs (where they no longer live in .env) keep working; the provider's
// env fallback makes this identical to a plain process.env read in env mode.
const IRIS_SLACK_APP_TOKEN = await getSecretProvider().get("IRIS-SLACK-APP-TOKEN");
const IRIS_SLACK_BOT_TOKEN = await getSecretProvider().get("IRIS-SLACK-BOT-TOKEN");
const TELEGRAM_BOT_TOKEN = await getSecretProvider().get("TELEGRAM-BOT-TOKEN");

interface ParsedArgs {
	workingDir?: string;
	sandbox: SandboxConfig;
	downloadChannel?: string;
	// Iris extensions
	provider: string;
	model: string;
	environment: "preview" | "prod";
	apiPort: number;
}

function parseArgs(): ParsedArgs {
	const args = process.argv.slice(2);
	let sandbox: SandboxConfig = { type: "host" };
	let workingDir: string | undefined;
	let downloadChannelId: string | undefined;

	// Iris: provider/model from env first, CLI flags override
	let provider = process.env.IRIS_PROVIDER ?? "anthropic";
	let model = process.env.IRIS_MODEL ?? "claude-sonnet-4-5";
	let environment: "preview" | "prod" = (process.env.IRIS_ENV as "preview" | "prod") ?? "prod";
	let apiPort = parseInt(process.env.IRIS_API_PORT ?? "0", 10);

	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg.startsWith("--sandbox=")) {
			sandbox = parseSandboxArg(arg.slice("--sandbox=".length));
		} else if (arg === "--sandbox") {
			sandbox = parseSandboxArg(args[++i] || "");
		} else if (arg.startsWith("--download=")) {
			downloadChannelId = arg.slice("--download=".length);
		} else if (arg === "--download") {
			downloadChannelId = args[++i];
		} else if (arg.startsWith("--provider=")) {
			provider = arg.slice("--provider=".length);
		} else if (arg === "--provider") {
			provider = args[++i] || provider;
		} else if (arg.startsWith("--model=")) {
			model = arg.slice("--model=".length);
		} else if (arg === "--model") {
			model = args[++i] || model;
		} else if (arg.startsWith("--environment=")) {
			const env = arg.slice("--environment=".length);
			environment = env === "preview" ? "preview" : "prod";
		} else if (arg === "--environment") {
			const env = args[++i] || "prod";
			environment = env === "preview" ? "preview" : "prod";
		} else if (arg.startsWith("--api-port=")) {
			apiPort = parseInt(arg.slice("--api-port=".length), 10);
		} else if (arg === "--api-port") {
			apiPort = parseInt(args[++i] || "0", 10);
		} else if (!arg.startsWith("-")) {
			workingDir = arg;
		}
	}

	return {
		workingDir: workingDir ? resolve(workingDir) : undefined,
		sandbox,
		downloadChannel: downloadChannelId,
		provider,
		model,
		environment,
		apiPort,
	};
}

const parsedArgs = parseArgs();

// Handle --download mode
if (parsedArgs.downloadChannel) {
	if (!IRIS_SLACK_BOT_TOKEN) {
		console.error("Missing env: IRIS_SLACK_BOT_TOKEN");
		process.exit(1);
	}
	await downloadChannel(parsedArgs.downloadChannel, IRIS_SLACK_BOT_TOKEN);
	process.exit(0);
}

// Normal bot mode - require working dir
if (!parsedArgs.workingDir) {
	console.error("Usage: iris-runtime [--sandbox=host|docker:<name>] [--provider <p>] [--model <m>] [--environment preview|prod] [--api-port <port>] <working-directory>");
	console.error("       iris-runtime --download <channel-id>");
	console.error("Env vars: IRIS_PROVIDER, IRIS_MODEL, IRIS_ENV, IRIS_API_PORT, TELEGRAM_BOT_TOKEN, IRIS_SLACK_APP_TOKEN, IRIS_SLACK_BOT_TOKEN");
	process.exit(1);
}

const { workingDir, sandbox, provider, model, environment, apiPort } = {
	workingDir: parsedArgs.workingDir,
	sandbox: parsedArgs.sandbox,
	provider: parsedArgs.provider,
	model: parsedArgs.model,
	environment: parsedArgs.environment,
	apiPort: parsedArgs.apiPort,
};

// Slack is optional — sub-agents run bridge-only (no Slack connection needed)
const SLACK_ENABLED = !!(IRIS_SLACK_APP_TOKEN && IRIS_SLACK_BOT_TOKEN);

await validateSandbox(sandbox);

// Optional Langfuse attribute override (IRIS_LANGFUSE_HOOK), loaded before any run
// opens a trace. A missing or broken module only logs a warning.
await loadLangfuseHook();

// ============================================================================
// Engine (per-channel state + run/stop/compact/reset flows)
// ============================================================================

const engine = await createEngine({ workingDir, sandbox, provider, model, botToken: IRIS_SLACK_BOT_TOKEN });

// ============================================================================
// Migration — move flat channel dirs into slack/ and telegram/ subdirectories
// ============================================================================

function migrateChannelDirs(dir: string): void {
	if (!existsSync(dir)) return;
	const entries = readdirSync(dir, { withFileTypes: true });
	let migrated = 0;

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const name = entry.name;

		// Skip already-structured dirs and special dirs
		if (
			name === "slack" || name === "telegram" || name === "data" || name === "meta" ||
			name === "events" || name === "sessions" ||
			name.startsWith("SESSION-") || name.startsWith("BRIDGE-") ||
			name.startsWith("ESCALATE-") || name.startsWith("SELFHEAL-") ||
			name.startsWith("WEBUI")
		) continue;

		let destSubdir: string | null = null;
		if (name.startsWith("tg-")) destSubdir = "telegram";
		else if (/^[CDGW]/.test(name)) destSubdir = "slack";

		if (!destSubdir) continue;

		const src = join(dir, name);
		const destDir = join(dir, destSubdir);
		const dest = join(destDir, name);

		if (!existsSync(dest)) {
			if (!existsSync(destDir)) mkdirSync(destDir, { recursive: true });
			renameSync(src, dest);
			log.logInfo(`[migrate] ${name} → ${destSubdir}/${name}`);
			migrated++;
		}
	}

	if (migrated > 0) log.logInfo(`[migrate] Moved ${migrated} channel director${migrated === 1 ? "y" : "ies"} to transport subdirectories`);
}

// ============================================================================
// Migration — rename the workingDir/data/ metadata subfolder to meta/
// (workingDir is itself named "data" on most installs, e.g. /iris/data,
// so workingDir/data/ read back as a confusing "data/data" stutter)
// ============================================================================

function migrateMetaDir(dir: string): void {
	const oldDir = join(dir, "data");
	const newDir = join(dir, "meta");
	if (!existsSync(oldDir) || existsSync(newDir)) return;
	renameSync(oldDir, newDir);
	log.logInfo("[migrate] data/ → meta/ (workingDir metadata subfolder)");
}

// ============================================================================
// Handler
// ============================================================================

// SlackBot and TelegramBot implement ChannelTransport, which is a superset of
// the engine's transport surface — the bots plug straight into the engine.
const handler: IrisHandler = {
	isRunning: (channelId) => engine.isRunning(channelId),
	handleStop: (channelId, slack) => engine.handleStop(channelId, slack),
	handleCompact: (channelId, slack) => engine.handleCompact(channelId, slack),
	handleReset: (channelId, slack) => engine.handleReset(channelId, slack),
	handleVerboseCommand: (channelId, slack, action) => engine.handleVerboseCommand(channelId, slack, action),
	handleEvent: (event, slack, isEvent) => engine.handleEvent(event, slack, isEvent),
	steer: (event, userName) => engine.steer(event, userName),
};

// ============================================================================
// Telegram handler
// ============================================================================

const telegramHandler: IrisTelegramHandler = {
	isRunning: (channelId) => engine.isRunning(channelId),
	handleStop: (channelId, bot) => engine.handleStop(channelId, bot),
	handleCompact: (channelId, bot) => engine.handleCompact(channelId, bot),
	handleReset: (channelId, bot) => engine.handleReset(channelId, bot),
	handleVerboseCommand: (channelId, bot, action) => engine.handleVerboseCommand(channelId, bot, action),
	handleEvent: (event, bot, isEvent) => engine.handleEvent(event, bot, isEvent),
	steer: (event) => engine.steer(event),
};

// ============================================================================
// Start
// ============================================================================

let sandboxLabel: string;
if (sandbox.type === "host") {
	sandboxLabel = "host";
} else if (sandbox.type === "docker") {
	sandboxLabel = `docker:${sandbox.container}`;
} else if (sandbox.type === "firecracker") {
	sandboxLabel = `firecracker:${sandbox.agentIp}`;
} else if (sandbox.type === "bwrap") {
	sandboxLabel = "bwrap";
} else {
	sandboxLabel = "firecracker-pool";
}
log.logStartup(workingDir, sandboxLabel);
log.logInfo(`iris-runtime: provider=${provider} model=${model} environment=${environment}`);

// Migrate flat channel dirs to slack/ and telegram/ subdirectories
migrateChannelDirs(workingDir);

// Migrate workingDir/data/ metadata subfolder to workingDir/meta/
migrateMetaDir(workingDir);

// ============================================================================
// Transports — constructed from env: Slack if tokens, Telegram if token,
// Bridge always. Registry order is the preference order for session
// operations (Slack, then Telegram, then Bridge).
// ============================================================================

const transports: (ChannelTransport & SessionInjector)[] = [];

const slackBot = SLACK_ENABLED
	? new SlackBotClass(handler, {
		appToken: IRIS_SLACK_APP_TOKEN,
		botToken: IRIS_SLACK_BOT_TOKEN,
		workingDir,
		store: new ChannelStore({ workingDir, botToken: IRIS_SLACK_BOT_TOKEN! }),
	})
	: null;
if (slackBot) transports.push(slackBot);

// `let` (not `const`): if Telegram start() fails below we drop the transport
// and null this reference so the downstream claim/QR/SIGINT block is skipped
// and `routeEvent` (which keys off the `transports` array) stops dispatching
// to a dead bot (#90).
let tgBot = TELEGRAM_BOT_TOKEN ? new TelegramBot(telegramHandler, { token: TELEGRAM_BOT_TOKEN, workingDir }) : null;
if (tgBot) transports.push(tgBot);

// Bridge is always available — sub-agents and the internal API can drive runs
// without any chat tokens. Reuses the Slack prompt fragments (status quo
// before profiles existed); a bridge-specific prompt is a decision for later.
const bridge = new BridgeTransport({
	promptProfile: { ...slackPromptProfile, transportId: "bridge" },
	workingDir,
	// Not `void`-discarded, unlike the other transports below — BridgeTransport's
	// per-channel queue awaits this to serialize runs against one context.jsonl.
	dispatch: (event, transport, isEvent) => engine.handleEvent(event, transport, isEvent),
});
transports.push(bridge);

// Web UI is optional — set IRIS_WEBUI_PORT to enable. Off by default, zero
// cost for chat-only installs.
const webuiPort = parseInt(process.env.IRIS_WEBUI_PORT ?? "0", 10);
const webTransport = webuiPort > 0
	? new WebTransport({
		port: webuiPort,
		workingDir,
		dispatch: (event, transport, isEvent) => engine.handleEvent(event, transport, isEvent),
		steer: (event) => engine.steer(event),
		commands: {
			stop: (channelId, transport) => engine.handleStop(channelId, transport),
			compact: (channelId, transport) => engine.handleCompact(channelId, transport),
			reset: (channelId, transport) => engine.handleReset(channelId, transport),
		},
	})
	: null;
if (webTransport) transports.push(webTransport);

// Startup consumers (transports, web UI password) have taken their copies —
// drop credential vars from process.env so shells spawned by HostExecutor
// inherit nothing sensitive. No-op in env mode; a var is only scrubbed when
// the store/broker can still resolve it or a transport already consumed it.
await scrubProcessEnv({
	// getSecretMeta consults only the store/broker — never the env fallback —
	// so unmigrated vars are retained rather than scrubbed into oblivion.
	resolvable: async (name) => (await getSecretMeta(name)) !== undefined,
	consumed: [
		...(slackBot ? ["IRIS_SLACK_APP_TOKEN", "IRIS_SLACK_BOT_TOKEN"] : []),
		...(tgBot ? ["TELEGRAM_BOT_TOKEN"] : []),
	],
	extraSensitiveEnvVars: loadExtraSensitiveEnvVars(workingDir),
});

// ============================================================================
// Wiring — API server, bridge server, transport startup, events watchers
// ============================================================================

// Start internal API server (default port 3000, always-on for sub-agent escalation)
const effectiveApiPort = apiPort > 0 ? apiPort : 3000;
startApiServer(effectiveApiPort, workingDir, engine.channelStates, () => transports, {
	// Same in-process handle WebTransport's Stop button gets — the API is a fourth
	// adapter onto engine.handleStop, not a layer the transports call through.
	stop: (channelId, transport) => engine.handleStop(channelId, transport),
});

// Route synthetic events to the transport that owns the channel
// (tg-* → Telegram; Slack, then Bridge, is the fallback owner)
const routeEvent = (event: TransportEvent & { type: "mention" }): boolean => {
	const transport = transports.find((t) => t.ownsChannel(event.channel));
	return transport ? transport.enqueueEvent(event) : false;
};

// Watch slack/events/, telegram/events/, and root events/ for backward compat.
// Constructed BEFORE the bridge server, started after the transports are ready:
// EventsWatcher stamps its start time at construction and drops any event file
// older than that as a stale replay. The bridge server answers a request by
// writing an event file into events/, so a request accepted before this point
// had its event file deleted and the caller waited out the full bridge timeout
// for nothing (issue #128).
const watchDirs = ["slack/events", "telegram/events", "events"];
const watchers = watchDirs.map(sub =>
	createEventsWatcher(workingDir, { enqueueEvent: routeEvent }, sub === "events" ? undefined : sub.split("/")[0]),
);

// Start bridge server if requested (sub-agents only — set IRIS_BRIDGE_PORT)
const bridgePort = parseInt(process.env.IRIS_BRIDGE_PORT ?? "0", 10);
if (bridgePort > 0) {
	startBridgeServer(bridgePort, workingDir);
}

if (slackBot) {
	slackBot.start();
} else {
	log.logInfo("Slack tokens not set — running in bridge-only mode");
}

if (webTransport) {
	webTransport.start();
	process.on("SIGINT", () => { webTransport.stop(); });
	process.on("SIGTERM", () => { webTransport.stop(); });
}

if (tgBot) {
	// Const alias for the closures below: `tgBot` is `let` so the start()
	// failure path can null it, but a const alias keeps the SIGINT/SIGTERM
	// handlers' narrowing sound under strict null checks.
	const telegram = tgBot;
	try {
		await telegram.start();
	} catch (err) {
		// Invalid/revoked TELEGRAM_BOT_TOKEN or no network path to
		// api.telegram.org. Previously start() threw here and crashed the whole
		// iris process, taking Slack/bridge/web down with it. Drop the transport
		// so routeEvent stops dispatching to it and continue with the rest (#90).
		log.logWarning(
			"[telegram] Failed to start Telegram transport; Telegram disabled.",
			err instanceof Error ? err.message : String(err),
		);
		const idx = transports.indexOf(telegram);
		if (idx !== -1) transports.splice(idx, 1);
		tgBot = null;
	}

	if (tgBot) {
		// Force reclaim — reset owner so a new user can claim
		if (process.env.IRIS_TELEGRAM_FORCE_RECLAIM === "true") {
			telegram.claim.reset();
			log.logInfo("[telegram] Force reclaim — previous owner cleared.");
		}

		// If bot is unclaimed, generate a claim token and print it to the terminal
		if (!telegram.claim.isClaimed()) {
			const token = telegram.claim.generateToken();
			log.logInfo("[telegram] Bot is unclaimed. Send this token to your bot on Telegram to claim it:");
			log.logInfo("");
			log.logInfo(`    ${token}`);
			log.logInfo("");
			if (telegram.username) {
				// Deep link opens a chat with the bot with "/start <token>" pre-filled —
				// scanning it and hitting Send claims the bot without typing anything.
				const claimLink = `https://t.me/${telegram.username}?start=${token}`;
				log.logInfo("[telegram] Or scan this QR code to open the bot with the token pre-filled:");
				qrcodeTerminal.generate(claimLink, { small: true }, (qr) => console.log(qr));
			} else {
				log.logInfo("[telegram] Or scan this QR code and paste the token into the chat:");
				qrcodeTerminal.generate(token, { small: true }, (qr) => console.log(qr));
			}
			log.logInfo("[telegram] Token expires in 10 minutes. Restart Iris to generate a new one.");
			log.logInfo("[telegram] To force re-claim later, set IRIS_TELEGRAM_FORCE_RECLAIM=true and restart.");
		}

		process.on("SIGINT", () => { telegram.stop(); });
		process.on("SIGTERM", () => { telegram.stop(); });
	}
} else {
	log.logInfo("Telegram token not set — Telegram transport disabled");
}

if (!slackBot && !tgBot) {
	log.logInfo("⚡️ Bridge-only mode active");
}

// Transports are ready — safe to start delivering events (see the watcher
// construction above for why start() is split from the constructor).
watchers.forEach(w => w.start());

// Close MCP clients on shutdown so stdio server children don't orphan.
// Bounded so a hung server can't stall shutdown.
const shutdown = async () => {
	log.logInfo("Shutting down...");
	watchers.forEach(w => w.stop());
	await Promise.race([shutdownMcp(), new Promise((r) => setTimeout(r, 2000))]);
	process.exit(0);
};
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });
